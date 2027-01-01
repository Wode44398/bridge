import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { genEmit } from '@bridge/core/runtime/gen.mjs';
import { pendingQuestions } from '@bridge/core/runtime/questions.mjs';
import { setGroupHooks } from '@bridge/core/runtime/session-family/group-hooks.mjs';
import { approvalBridge, askToolCard } from './approvals/bridge.mjs';
import path from 'node:path';
import os from 'node:os';
import { runCodexChat } from './agents/codex.mjs';
import { installAdopter, rememberOwner } from './agents/codex/adopt.mjs';
import { isContinue } from './agents/codex/continue-text.mjs';
import { createProject } from './codex-projects.mjs';
import * as history from './codex-history.mjs';
import { claimThread, forgetThread, _resetOwnershipForTest } from './ownership.mjs';
import { _setRegistryFileForTest, upsertAccount, setPoolSettings, setRouterSettings } from './pool/accounts.mjs';
import { createHome } from './pool/homes.mjs';
import { clearCooldown, _resetLimitsForTest, _storeForTest } from './pool/limits.mjs';
import { getAppServer } from './runtime/instances.mjs';
import { saveReliability } from './reliability.mjs';
import { startRecovery, refreshRecoverySettings, setAgentsPending } from './recovery.mjs';
import { records, pendingRecoveries, cancelRecovery, interruptForChildCard, recoverySaved, claim } from './recovery/state.mjs';
import { limitTime } from './recovery/windows.mjs';
import { interruptedBy, schedule } from './recovery/policy.mjs';
import { resolveRecovery } from './recovery/resume.mjs';
import { watchRecovery } from './recovery/track.mjs';

const failed = { text: '半段答复', status: 'failed', isError: true };
const network = { ...failed, errorInfo: { responseStreamDisconnected: { httpStatusCode: null } } };
const full = { ...failed, errorInfo: 'usageLimitExceeded' };
const done = { text: '已完成', status: 'completed', isError: false };
const crash = { ...failed, errorMsg: 'Codex App Server 已退出（1）' };

function rig(t, { probe = async () => true, prepare = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cx-recover-'));
  const sid = randomUUID(), ctx = {
    kind: 'admin', key: 'admin', allowCodex: true, cwd: dir, dataDir: dir, shell: false,
    codexHist: path.join(dir, 'hist'), codexProjects: path.join(dir, 'projects.json'), uploads: path.join(dir, 'uploads'),
  };
  _setRegistryFileForTest(path.join(dir, 'pool', 'accounts.json'));
  _resetOwnershipForTest();
  _resetLimitsForTest();
  const project = createProject(ctx.codexProjects, ctx, { path: dir });
  const server = getAppServer('local');
  const calls = [], queue = [], results = [];
  let resolve = () => ctx;
  const boot = () => startRecovery({ resolve: e => resolve(e), probe });
  let sched = boot();
  const native = { id: 'p1', status: 'failed', completedAt: 1 };
  t.mock.method(server, 'ensureStarted', async () => {});
  t.mock.method(server, 'request', async (name) => {
    if (name === 'thread/queue/list') return { data: queue };
    if (name === 'thread/turns/list') return { data: [{ ...native }] };
    return { data: [] };
  });
  t.mock.method(server, 'runTurn', async o => {
    if (o.turn.additionalContext?.['bridge.recovery']) {
      prepare?.(o);
      await o.thread.beforeTurn();
      if (o.signal.aborted) return { threadId: sid, status: 'interrupted', text: '', isError: false };
    }
    calls.push(o);
    o.onSession(sid);
    native.id = 'p' + calls.length;
    o.onTurnStarted(native.id);
    const result = results.shift() || done;
    return { threadId: sid, ...(typeof result === 'function' ? await result(o) : result) };
  });
  t.after(() => {
    sched.close();
    _setRegistryFileForTest(null);
    _resetOwnershipForTest();
    _resetLimitsForTest();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return {
    sid, ctx, calls, results, native, queue, project,
    setResolve(fn) { resolve = fn; },
    send(r = network, args = {}) {
      results.push(r);
      return runCodexChat(null, null, { ctx, message: '原始请求', codexProject: project, attachments: [],
        codexApproval: 'on-request', codexSandbox: 'read-only', codexMode: 'plan', ...args });
    },
    reboot() { sched.close(); sched = boot(); },
    async fire() { const e = records.get(sid); if (e) e.fireAt = 0; await sched.tick(); },
    pending: () => pendingRecoveries(ctx)[0],
    saved: () => history.loadConversation(sid, ctx.codexHist, { home: null, journal: true }),
    ledger: () => readFileSync(path.join(dir, 'pool', 'recovery.json'), 'utf8'),
  };
}

test('仅认可恢复的终态，鉴权、请求配置、成功和主动打断不再请求', () => {
  assert.equal(interruptedBy(crash), 'restart');
  assert.equal(interruptedBy(network), 'network');
  assert.equal(interruptedBy(full), 'limit');
  assert.equal(interruptedBy({ ...failed, errorMsg: 'Codex turn failed' }, { codexErrorInfo: 'responseTooManyFailedAttempts' }), 'network');
  for (const n of [400, 401, 403, 404, 429]) assert.equal(interruptedBy({ ...failed, errorInfo: { httpConnectionFailed: { httpStatusCode: n } } }), '');
  for (const n of [502, 503, 504]) assert.equal(interruptedBy({ ...failed, errorInfo: { httpConnectionFailed: { httpStatusCode: n } } }), 'network');
  for (const r of [{ ...done, text: 'ECONNRESET' }, { ...network, status: 'interrupted' }, { ...full, limit: { kind: 'auth' } },
    { ...failed, errorMsg: 'SSL certificate ECONNRESET' }, { ...failed, errorMsg: 'invalid_request_error' }]) assert.equal(interruptedBy(r), '');
  for (const [reason, n] of [['restart', 3], ['network', 10], ['limit', 3]]) assert.equal(schedule({ attempts: { [reason]: n } }, reason, 1), null);
});

test('流式断线落盘，离线探测不消耗轮次，恢复时只发一句继续并保留计划和审批', async t => {
  let online = false;
  const a = rig(t, { probe: () => online });
  await a.send(o => {
    o.onNotification('error', { willRetry: false, error: { codexErrorInfo: 'responseStreamConnectionFailed' } });
    return { ...failed, errorMsg: 'Codex turn failed' };
  });
  assert.equal(a.pending().reason, 'network');
  assert.doesNotMatch(a.ledger(), /原始请求|authorization|cookie|半段答复/i);
  assert.deepEqual(pendingRecoveries({ key: 'elsewhere' }), []);
  a.reboot();
  await a.fire();
  assert.equal(a.calls.length, 1);
  assert.equal(a.pending().attempt, 1);
  online = true;
  await Promise.all([a.fire(), a.fire()]);
  assert.equal(a.calls.length, 2);
  const b = a.calls[1];
  assert.equal(b.threadId, a.sid);
  assert.ok(isContinue(b.message));
  assert.equal(b.sandbox, a.calls[0].sandbox);
  assert.equal(b.approvalPolicy, a.calls[0].approvalPolicy);
  assert.equal(b.turn.collaborationMode.mode, 'plan');
  assert.deepEqual(b.images, []);
  assert.match(b.turn.additionalContext['bridge.recovery'].value, /不可撤销/);
  assert.equal(a.pending(), undefined);
  assert.deepEqual(a.saved().messages.map(x => x.text), ['原始请求', '半段答复\n\n已完成']);
  assert.equal(a.saved().messages[1].record.turnId, 'p1');
});

test('进程突然退出，当前未写完的首轮可从原生中断点恢复，真实原文不重发', async t => {
  const a = rig(t), { sid, ctx } = a;
  claimThread(ctx, sid, 'local');
  history.ensureConversation(sid, ctx.codexHist, { projectId: a.project.id, accountId: 'local' });
  const gen = { sessionId: sid, cwd: ctx.cwd, userText: '首轮未写完', turnId: 'p1', projectId: a.project.id,
    abort: new AbortController(), accountId: 'local', approvalPolicy: 'on-request', sandbox: 'read-only' };
  watchRecovery(ctx, gen, null, () => ({ userAttachments: [{ path: 'display-only.jpg' }] }));
  gen.recovery.event({ type: 'turn', turnId: 'p1' });
  assert.deepEqual(a.saved().messages, []);
  a.reboot();
  assert.equal(a.pending().reason, 'restart');
  Object.assign(a.native, { status: 'interrupted', completedAt: null });
  await a.fire();
  assert.equal(a.calls.length, 1);
  assert.ok(isContinue(a.calls[0].message));
  assert.equal(a.calls[0].sandbox, 'read-only');
  assert.deepEqual(a.calls[0].images, []);
  assert.deepEqual(a.saved().messages.map(x => x.text), ['首轮未写完', '已完成']);
  assert.equal(a.saved().messages[0].attachments[0].path, 'display-only.jpg');
});

test('重启时已经完成、主动打断、另开新轮、原生队列有消息或会话已归档均不接管', async t => {
  const a = rig(t);
  for (const [i, patch] of [{ status: 'completed' }, { status: 'interrupted', completedAt: 123 }, { id: 'other' }, {}, {}].entries()) {
    await a.send(crash, { sessionId: i ? a.sid : null });
    assert.equal(a.pending().reason, 'restart');
    Object.assign(a.native, { status: 'interrupted', completedAt: null }, patch);
    if (i === 3) a.queue.push({});
    if (i === 4) history.setArchived(a.sid, a.ctx.codexHist);
    await a.fire();
    a.queue.length = 0;
    assert.equal(a.pending(), undefined);
    assert.equal(a.calls.length, i + 1);
  }
});

test('正在等待的审批、提问、子智能体请求，停止信号和 Codex 已自行重试成功均不自动继续', async t => {
  const a = rig(t);
  for (const action of ['question', 'perm_request', 'async', 'agent', 'abort', 'ok']) {
    let gen;
    await a.send(o => {
      if (action === 'async') o.onNotification('item/completed', { threadId: a.sid, item: { type: 'agentMessage', delivery: 'async', questions: [{}] } });
      else if (action === 'agent') setAgentsPending(a.ctx, a.sid, true);
      else if (action === 'abort') gen.abort.abort();
      else if (action === 'ok') { o.onNotification('error', { willRetry: true, error: { message: 'ECONNRESET' } }); return done; }
      else gen.recovery.card(action, true);
      if (action === 'abort') assert.equal(records.size, 0);
      return network;
    }, { sessionId: a.calls.length ? a.sid : null, onGen: g => { gen = g; } });
    assert.equal(records.size, 0, action);
    setAgentsPending(a.ctx, a.sid, false);
  }
});

test('限额等待按重置时间恢复，重置卡提前解除，重启与再遇限额不会重复用户消息', async t => {
  const a = rig(t);
  const reset = Math.floor(Date.now() / 1000) + 1800;
  _storeForTest('local', { rateLimits: { primary: { usedPercent: 100, resetsAt: reset } } });
  await a.send(full);
  assert.equal(a.pending().reason, 'limit');
  assert.equal(a.pending().fireAt, reset * 1000 + 5000);
  a.reboot();
  clearCooldown('local');
  assert.ok(a.pending().fireAt <= Date.now() + 5000);
  a.results.push(full);
  await a.fire();
  assert.equal(a.pending().attempt, 2);
  assert.equal(a.pending().turnId, 'p1');
  assert.equal(records.get(a.sid).nativeId, 'p2');
  await a.fire();
  assert.equal(a.saved().messages.length, 2);
  assert.equal(a.saved().messages[1].record.status, 'done');
  assert.ok(a.calls.slice(1).every(c => isContinue(c.message)));
});

test('等待期间取消、改设置、用户发话、失去会话归属或身份失效，重启也不再补发', async t => {
  const a = rig(t);
  await a.send();
  assert.equal(cancelRecovery({ key: 'elsewhere' }, a.sid, 'p1'), false);
  assert.equal(cancelRecovery(a.ctx, a.sid, 'old'), false);
  assert.equal(cancelRecovery(a.ctx, a.sid, 'p1'), true);
  a.reboot();
  assert.equal(a.pending(), undefined);
  await a.send(network, { sessionId: a.sid });
  saveReliability(a.ctx, { autoResumeOnNetwork: false });
  refreshRecoverySettings(a.ctx);
  assert.equal(a.pending(), undefined);
  saveReliability(a.ctx, { autoResumeOnNetwork: true });
  await a.send(network, { sessionId: a.sid });
  await a.send(done, { sessionId: a.sid });
  assert.equal(a.pending(), undefined);
  await a.send(network, { sessionId: a.sid });
  forgetThread(a.sid);
  await a.fire();
  assert.equal(a.pending(), undefined);
  await a.send(network, { sessionId: a.sid });
  a.setResolve(() => null);
  await a.fire();
  assert.equal(a.calls.length, 6);
  assert.equal(resolveRecovery({ lane: 'u:missing-codex-' + randomUUID(), key: 'admin' }), null);
});

test('正在探测时新消息先接手，旧回调不能动新等待', async t => {
  let unblock;
  const a = rig(t, { probe: () => new Promise(r => { unblock = r; }) });
  await a.send();
  const firing = a.fire();
  assert.ok(unblock);
  await a.send(network, { sessionId: a.sid });
  unblock(true);
  await firing;
  assert.equal(a.calls.length, 2);
  assert.equal(a.pending().turnId, 'p2');
});

test('认领的排队消息接手失败轮后只继续最后一条，队列和插话都不拼回请求', async t => {
  const a = rig(t);
  await a.send(network);
  const fake = { adoptTurn: async (sid, id, cb) => {
    cb.onNotification('item/completed', { threadId: sid, item: { type: 'userMessage', content: [{ type: 'text', text: '已排队' }] } });
    cb.onSteer({ id: 'steer', text: '已插话' });
    return network;
  } };
  installAdopter(fake);
  rememberOwner(a.sid, { ctx: a.ctx, histDir: a.ctx.codexHist, project: a.project, cwd: a.ctx.cwd, accountId: 'local', approvalPolicy: 'on-request', sandbox: 'read-only' });
  fake.onUnsolicitedTurn(a.sid, { id: 'queued' });
  await new Promise(r => setImmediate(r));
  assert.equal(a.pending().turnId, 'queued');
  a.native.id = 'queued';
  await a.fire();
  assert.equal(a.calls.length, 2);
  assert.ok(isContinue(a.calls[1].message));
  assert.deepEqual(a.saved().messages.filter(x => x.role === 'user').map(x => x.text), ['原始请求', '已排队']);
});

test('两次等待的编号独立，先前的取消不能撤掉新重试；延后的周额度重置会延长有效期', async t => {
  const a = rig(t);
  await a.send(full);
  const old = a.pending();
  const reset = Math.floor(Date.now() / 1000) + 48 * 3600;
  _storeForTest('local', { rateLimits: { secondary: { usedPercent: 100, resetsAt: reset } } });
  assert.equal(a.pending().fireAt, reset * 1000 + 5000);
  assert.ok(records.get(a.sid).expires > reset * 1000);
  a.results.push(full);
  await a.fire();
  assert.notEqual(a.pending().waitId, old.waitId);
  assert.equal(a.pending().turnId, old.turnId);
  assert.equal(cancelRecovery(a.ctx, a.sid, old.turnId, old.waitId), false);
  assert.equal(cancelRecovery(a.ctx, a.sid, old.turnId, a.pending().waitId), true);
});

test('换号策略只考虑可达的备用账号，两个窗口都耗尽的账号要等到最后一个重置', t => {
  const a = rig(t), now = Math.floor(Date.now() / 1000);
  const home = createHome('cx-second');
  writeFileSync(path.join(home, 'auth.json'), '{}');
  upsertAccount({ id: 'cx-second', label: 'second', kind: 'chatgpt', home });
  const used = sec => ({ usedPercent: 100, resetsAt: now + sec });
  _storeForTest('local', { rateLimits: { primary: used(100), secondary: used(900) } });
  _storeForTest('cx-second', { rateLimits: { primary: used(400) } });
  setRouterSettings({ enabled: true, seamless: true });
  assert.equal(limitTime(a.ctx, { accountId: 'local' }), (now + 400) * 1000);
  setRouterSettings({ seamless: false });
  assert.equal(limitTime(a.ctx, { accountId: 'local' }), (now + 900) * 1000);
});

test('工具中枢和外部子任务绕开普通发送路径的审批也会同步暂停恢复，答复后才重新登记', async t => {
  const a = rig(t);
  let gen;
  const cards = [];
  await a.send(async () => {
    const o = { getGen: () => gen, send: ev => genEmit(gen, ev), signal: gen.abort.signal };
    const read = () => JSON.parse(a.ledger()).entries[0]?.card;
    const call = askToolCard(a.ctx, o, { namespace: 'bridge', tool: 'test', strict: true });
    cards.push(read());
    pendingQuestions.get(gen.events.at(-1).qid).settle({ decision: 'deny' });
    await call;
    cards.push(read());
    const ask = approvalBridge(a.ctx, o);
    const cmd = ask({ method: 'item/commandExecution/requestApproval', id: 21, params: { threadId: a.sid, command: 'example' } });
    cards.push(read());
    pendingQuestions.get(gen.events.at(-1).qid).settle({ decision: 'deny' });
    await cmd;
    cards.push(read());
    setAgentsPending(a.ctx, a.sid, true);
    interruptForChildCard(a.ctx, a.sid);
    setAgentsPending(a.ctx, a.sid, false);
    return crash;
  }, { onGen: g => { gen = g; } });
  assert.deepEqual(cards, [true, false, true, false]);
  assert.equal(records.size, 0);
});

test('审批权限收紧与工作组暂停立即阻止无人恢复', async t => {
  const a = rig(t);
  await a.send(network, { codexApproval: 'never', codexSandbox: 'danger-full-access' });
  history.updateThreadMeta(a.sid, a.ctx.codexHist, { relayPermission: 'ask' });
  await a.fire();
  assert.equal(a.pending(), undefined);
  await a.send(network, { sessionId: a.sid });
  const off = setGroupHooks({ paused: (_ctx, agent, sid) => agent === 'codex' && sid === a.sid ? 'member' : '' });
  try { await a.fire(); } finally { off(); }
  assert.equal(a.pending(), undefined);
  assert.equal(a.calls.length, 2);
});

test('模型中心子任务的 turn.over 先于父轮失败撤掉审批卡，不能被当成已答复', async t => {
  const a = rig(t);
  let gen;
  const marked = [];
  await a.send(async () => {
    const over = new AbortController();
    const approve = approvalBridge(a.ctx, {
      getGen: () => gen, send: ev => genEmit(gen, ev),
      signal: AbortSignal.any([gen.abort.signal, over.signal]),
    });
    const card = approve({ method: 'item/commandExecution/requestApproval', id: 77,
      params: { threadId: randomUUID(), command: 'example' } });
    marked.push(JSON.parse(a.ledger()).entries[0].card);
    over.abort();
    await card;
    marked.push(gen.abort.signal.aborted);
    return crash;
  }, { onGen: g => { gen = g; } });
  assert.deepEqual(marked, [true, false]);
  assert.equal(a.pending(), undefined);
  a.reboot();
  assert.equal(records.size, 0);
});

test('取消写盘失败时内存立即停止，重启时拒绝陈旧快照', async t => {
  const a = rig(t);
  await a.send();
  const tmp = path.join(a.ctx.dataDir, 'pool', 'recovery.json.tmp');
  mkdirSync(tmp);
  t.mock.method(console, 'error', () => {});
  assert.ok(cancelRecovery(a.ctx, a.sid));
  assert.equal(recoverySaved(), false);
  assert.equal(records.size, 0);
  assert.ok(JSON.parse(a.ledger()).entries.length);
  rmSync(tmp, { recursive: true });
  a.reboot();
  assert.equal(a.pending(), undefined);
  assert.equal(recoverySaved(), true);
  assert.deepEqual(JSON.parse(a.ledger()).entries, []);
});

test('自动恢复准备阶段保留旧台账，停止信号立即取消且不再调用 Codex', async t => {
  const a = rig(t);
  await a.send();
  const e = records.get(a.sid);
  const fake = { abort: new AbortController(), settled: new Promise(() => {}) };
  claim(e, fake);
  assert.equal(a.pending(), undefined);
  assert.equal(JSON.parse(a.ledger()).entries[0].turnId, e.turnId);
  fake.abort.abort();
  assert.deepEqual(JSON.parse(a.ledger()).entries, []);
  assert.equal(a.calls.length, 1);
});

test('代发依赖的默认权限调低后不继续，真人明确选择的档位不跟着默认值变', async t => {
  const a = rig(t);
  const defaults = { codexApproval: undefined, codexSandbox: undefined };
  await a.send(network, defaults);
  setPoolSettings({ approval: { admin: { approvalPolicy: 'untrusted', sandbox: 'read-only' } } });
  await a.fire();
  assert.equal(a.calls.length, 1);
  assert.equal(a.pending(), undefined);
  await a.send(network, { sessionId: a.sid, codexApproval: 'on-request', codexSandbox: 'workspace-write' });
  setPoolSettings({ approval: { admin: { approvalPolicy: 'never', sandbox: 'danger-full-access' } } });
  await a.fire();
  assert.equal(a.calls.length, 3);
  assert.equal(a.calls.at(-1).approvalPolicy, 'on-request');
  assert.equal(a.calls.at(-1).sandbox, 'workspace-write');
});

test('原生 turn/start 之前收到新的子任务审批、关闭开关或出现更新的原生轮次，准备中的恢复均会停止', async t => {
  let action;
  const a = rig(t, { prepare: () => action() });
  const actions = [
    () => setAgentsPending(a.ctx, a.sid, true),
    () => { a.native.id = 'newer'; },
    () => { saveReliability(a.ctx, { autoResumeOnNetwork: false }); refreshRecoverySettings(a.ctx); },
  ];
  for (const [i, fn] of actions.entries()) {
    action = fn;
    await a.send(network, { sessionId: i ? a.sid : null });
    assert.equal(a.pending().reason, 'network');
    await a.fire();
    assert.equal(a.calls.length, i + 1);
    assert.equal(a.pending(), undefined);
    setAgentsPending(a.ctx, a.sid, false);
  }
});

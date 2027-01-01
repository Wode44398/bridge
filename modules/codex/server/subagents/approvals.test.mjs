import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// 在加载任何核心模块之前先切换临时数据根与测试身份。
import { box, ctxOf, pool, users, setPolicy } from '../testing/member-harness.mjs';
const { busTap } = await import('@bridge/core/runtime/bus.mjs');
const { setCurrentGen, clearCurrentGenIfMatches } = await import('@bridge/core/runtime/gen.mjs');
const { INTERNAL_IDENTITY } = await import('@bridge/core/runtime/identity.mjs');
const { keepAwakeState, liveCodexChildren } = await import('@bridge/core/runtime/keep-awake.mjs');
const { pendingQuestions, sessionQuestions } = await import('@bridge/core/runtime/questions.mjs');
const { codexAgentOps } = await import('../agent-ops.mjs');
const { codexGenKey } = await import('../agents/codex/gen.mjs');
const { ensureConversation } = await import('../codex-history.mjs');
const { claimThread } = await import('../ownership.mjs');
const { answerPlan } = await import('../pending-cards.mjs');
const { endCodexForAccount, wireAccountLifecycle } = await import('../lifecycle.mjs');
const { busy, reapIdle } = await import('../pool/hosts.mjs');
const { agentsPending } = await import('../recovery/state.mjs');
const { getAppServer, removeAppServer, retireAppServer } = await import('../runtime/instances.mjs');
const { agentPending, cancelAgentCards } = await import('./approvals.mjs');
const { trackAgentRequests, stopChildTurns } = await import('./requests.mjs');
box._forceBoxForTest(false);
setPolicy({ member: { hostChatgpt: true } });

const tick = () => new Promise((resolve) => setImmediate(resolve));
const command = 'item/commandExecution/requestApproval';
const edit = 'item/fileChange/requestApproval';
const question = 'item/tool/requestUserInput';
const permissions = 'item/permissions/requestApproval';
const mcp = 'mcpServer/elicitation/request';

function fixture(t, kind = 'admin', accountKind = 'apikey') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cx-agent-card-'));
  pool._setRegistryFileForTest(path.join(dir, 'registry', 'accounts.json'));
  const admin = { kind: 'admin', key: 'admin', allowCodex: true, cwd: path.join(dir, 'work'), codexHist: path.join(dir, 'hist') };
  const ctx = kind === 'admin' ? admin : ctxOf('bob');
  mkdirSync(ctx.cwd, { recursive: true });
  const owners = new Map(), threads = new Map(), replies = [], notices = [], interrupts = [];
  const server = getAppServer('cx-test-' + randomUUID());
  pool.upsertAccount({ id: server.id, kind: accountKind, shared: true });
  server.agentRequests = trackAgentRequests(server, (id) => owners.get(id));
  const off = busTap((key, ev) => { if (ev.type === 'question') notices.push([key, ev.sessionId, ev.pending]); });
  const connect = () => {
    server.proc = { stdin: { writable: true, write: (line) => replies.push(JSON.parse(line)) } };
    server.ready = true;
  };
  const disconnect = () => {
    server.expectedExit = server.proc;
    server._handleExit(server.proc, 'test');
  };
  connect();
  server.request = async (m, p) => {
    if (m === 'turn/interrupt') { interrupts.push(p); return {}; }
    assert.equal(m, 'thread/read');
    return { thread: threads.get(p.threadId) };
  };
  const note = (method, threadId, params) => server._handleNotification(method, { threadId, ...params });
  const start = (id, turnId = 'turn') => note('turn/started', id, { turn: { id: turnId } });
  const end = (id, turnId = 'turn') => note('turn/completed', id, { turn: { id: turnId } });
  const open = (session = randomUUID(), owner = {}) => {
    const who = owner.ctx || ctx;
    ensureConversation(session, who.codexHist, { titleHint: '测试', accountId: server.id });
    claimThread(who, session, server.id);
    owners.set(session, { ctx, cwd: ctx.cwd, accountId: server.id, ...owner });
    server.turns.set(session, { turnId: 'turn', finish: () => server.turns.delete(session) });
    start(session);
    end(session);
    return session;
  };
  const root = open();
  const child = (parent = root, sessionId = root, id = randomUUID()) => {
    threads.set(id, { id, parentThreadId: parent, sessionId, cwd: ctx.cwd,
      source: { subAgent: { thread_spawn: { parent_thread_id: parent, agent_path: '/root/' + id.slice(-6) } } } });
    start(id);
    return id;
  };
  const ask = (id, threadId, method = command, extra = {}) => server._handleServerRequest({
    id, method, params: { threadId, turnId: 'turn', itemId: 'same', command: 'echo test', cwd: ctx.cwd, ...extra },
  });
  const cards = (session = root) => agentPending(ctx, { session }).pending;
  const reply = (id) => replies.find((r) => r.id === id)?.result;
  t.after(async () => {
    off();
    if (server.proc) disconnect();
    await tick();
    await removeAppServer(server.id, { graceful: false });
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { admin, ctx, server, owners, threads, notices, interrupts, connect, disconnect, open, root, child, start, end, note, ask, cards, replies, reply };
}

test('两条主会话和孙线程同时问，答复只到目标请求，父轮结束与换号均不清卡', async (t) => {
  const f = fixture(t);
  const { root, ctx, cards, ask } = f;
  const other = f.open();
  const a = f.child(), b = f.child(a), c = f.child(other, other);
  f.threads.get(a).sessionId = a;
  const gen = { sessionId: root, done: false, events: [], subscribers: new Set() };
  setCurrentGen(codexGenKey(ctx.key), gen);
  t.after(() => clearCurrentGenIfMatches(codexGenKey(ctx.key), gen));
  ask(0, a);
  ask(1, b, question, { questions: [{ id: 'q', question: '哪一种？', options: [{ label: '乙' }] }] });
  ask(2, c, mcp, { serverName: 'form', requestedSchema: { properties: { n: { type: 'integer' } } } });
  ask(3, a, permissions, { permissions: { network: { enabled: true } } });
  await tick();
  assert.deepEqual(cards().map((c) => c.codex.requestId).sort(), [0, 1, 3]);
  assert.ok(cards().every((ev) => ev.sessionId === root && ev.codex.agentPath.startsWith('/root/')));
  assert.equal(cards(other)[0].codex.threadId, c);
  assert.equal(new Set([...cards(), ...cards(other)].map((e) => e.qid)).size, 4);
  assert.equal(agentsPending(ctx, root), true);
  assert.equal(gen.events.length, 0);
  gen.done = true;
  f.owners.set(root, { ...f.owners.get(root), accountId: 'cx-new' });
  const find = (id) => cards().find((ev) => ev.codex.requestId === id);
  const { pending } = await codexAgentOps.pending(ctx, {}, {}, {});
  assert.equal(pending.length, 4);
  assert.equal(pending.find((p) => p.id === find(1).qid).agentThreadId, b);
  assert.equal(codexAgentOps.overview(ctx).running.length, 0);
  assert.equal((await codexAgentOps.wait(ctx, { sessionId: root, timeout: 0 }, {}, {})).status, 'needs_input');
  const { codexPending, codexActions } = await import('../collab/manage.mjs');
  assert.equal(codexPending(ctx, root).length, 3);
  const id = find(1).qid;
  assert.equal(answerPlan(ctx, { id, answers: ['乙'] }, { sessionId: other }).code, 'not_found');
  const answer = await codexActions.answer.run(ctx, root, { id, answers: ['乙'] });
  assert.equal(answer.ok, true, answer.reason);
  await tick();
  assert.deepEqual(f.reply(1), { answers: { q: { answers: ['乙'] } } });
  assert.equal(agentsPending(ctx, root), true);
  pendingQuestions.get(find(0).qid).settle({ decision: 'deny' });
  pendingQuestions.get(find(3).qid).settle({ decision: 'once' });
  pendingQuestions.get(cards(other)[0].qid).settle({ answers: [{ custom: '17' }] });
  await tick();
  assert.deepEqual(f.reply(0), { decision: 'decline' });
  assert.deepEqual(f.reply(3), { permissions: { network: { enabled: true } }, scope: 'turn' });
  assert.equal(f.reply(2).content.n, 17);
  assert.equal(cards().length + cards(other).length, 0);
  assert.equal(agentsPending(ctx, root), false);
  assert.deepEqual(f.notices.filter(([, sid]) => sid === root).map(([,, pending]) => pending), [true, true, true, true, true, false]);
});

test('未认领、串号、伪造父链、循环、过期轮号和非审批工具都不接手', async (t) => {
  const f = fixture(t);
  const wrong = f.open(undefined, { accountId: 'wrong' });
  const seat = f.open(undefined, { seat: { key: 'member' } });
  const id = f.child();
  f.threads.get(id).source.subAgent.thread_spawn.parent_thread_id = randomUUID();
  const missing = f.child();
  delete f.threads.get(missing).source;
  const cycle = randomUUID();
  f.child(cycle, f.root, cycle);
  const registered = f.open();
  const nested = f.child(registered);
  const bad = [id, missing, cycle, nested, f.child(wrong, wrong), f.child(seat, seat), f.child(randomUUID()), f.child(f.root, randomUUID())];
  bad.forEach((id, i) => f.ask(i, id));
  f.ask(20, f.child(), command, { turnId: 'wrong' });
  f.ask(21, f.child(), 'item/tool/call');
  f.ask(22, randomUUID());
  await tick();
  assert.equal(f.replies.length, bad.length + 3);
  for (const { id, result } of f.replies) {
    if (id === 21) assert.equal(result.success, false);
    else assert.deepEqual(result, { decision: 'decline' });
  }
  assert.equal(f.notices.length, 0);
});

test('改文件按子线程隔离同名 itemId，成员围栏不放宽，跨身份及仅限本人都不能代答', async (t) => {
  const f = fixture(t, 'user');
  const { ctx, root, ask, cards } = f;
  const one = f.child(), two = f.child();
  const change = (id, file) => f.note('item/started', id, { turnId: 'turn', item: { type: 'fileChange', id: 'same', changes: [{ path: file, kind: { type: 'add' }, diff: '示例' }] } });
  change(one, 'ok.txt');
  change(two, '../outside.txt');
  ask(0, one, edit);
  ask(1, two, edit);
  ask(2, one, command, { cwd: path.dirname(ctx.cwd) });
  ask(3, two, permissions, { permissions: { fileSystem: { write: ['../elsewhere'] } } });
  await tick();
  assert.equal(cards().length, 1);
  const card = cards()[0];
  assert.equal(card.preview.files[0].path, 'ok.txt');
  assert.equal(card.preview.files[0].diff, '示例');
  assert.equal(f.reply(1).decision, 'decline');
  assert.equal(f.reply(2).decision, 'decline');
  assert.deepEqual(f.reply(3).permissions, {});
  const stranger = { ...ctx, key: 'u:other' };
  assert.throws(() => agentPending(stranger, { session: root }), { status: 404 });
  assert.equal(answerPlan(stranger, { id: card.qid, decision: 'once' }).code, 'not_found');
  pendingQuestions.get(card.qid).userOnly = true;
  assert.equal(answerPlan(ctx, { id: card.qid, decision: 'once' }).code, 'forbidden');
  assert.equal(agentPending(ctx, { session: root }, { [INTERNAL_IDENTITY]: {} }).pending.length, 0);
  assert.deepEqual((await codexAgentOps.pending(ctx, {}, {}, {})).userOnlySessions, [root]);
  assert.equal((await codexAgentOps.wait(ctx, { sessionId: root, timeout: 0 }, {}, {})).userOnlyPending, true);
  assert.equal(cards().length, 1);
  cancelAgentCards({ key: 'u:other' });
  assert.equal(cards().length, 1);
  cancelAgentCards({ key: ctx.key });
  await tick();
  assert.equal(cards().length, 0);
  assert.equal(f.reply(0).decision, 'decline');
});

test('跨轮、resolved、进程重启和删会话均只收本轮卡，旧答复不能点到新请求', async (t) => {
  const f = fixture(t);
  const { root, cards, ask, note, end, start } = f;
  const id = f.child();
  ask(0, id);
  ask(1, id);
  await tick();
  const old = cards()[0].qid;
  note('serverRequest/resolved', randomUUID(), { requestId: 0 });
  assert.equal(cards().length, 2);
  note('serverRequest/resolved', id, { requestId: 0 });
  await tick();
  assert.equal(cards().length, 1);
  assert.equal(pendingQuestions.has(old), false);
  start(id, 'new');
  ask(2, id, command, { turnId: 'new' });
  end(id, 'turn');
  await tick();
  assert.deepEqual(cards().map((e) => e.codex.requestId), [2]);
  assert.equal(f.server.runningThreads.has(id), true);
  const before = cards()[0].qid;
  f.disconnect();
  f.connect();
  f.open(root);
  start(id, 'new');
  ask(2, id, command, { turnId: 'new' });
  await tick();
  assert.equal(cards().length, 1);
  assert.notEqual(cards()[0].qid, before);
  assert.equal(pendingQuestions.has(before), false);
  assert.equal(f.reply(2), undefined);
  note('thread/deleted', root);
  await tick();
  assert.equal(sessionQuestions.has(root), false);
  assert.equal(f.reply(2).decision, 'decline');
  note('thread/closed', id);
  assert.equal(f.server.threadRequestHandlerCount(id), 0);
});

test('确认归属期间已中断，迟到的查询结果不会重新弹卡', async (t) => {
  const f = fixture(t);
  const id = f.child();
  let resolve;
  f.server.request = () => new Promise((r) => { resolve = r; });
  f.ask(0, id);
  f.end(id);
  await tick();
  assert.equal(f.server.serverRequests.size, 0);
  assert.equal(f.reply(0).decision, 'decline');
  resolve({ thread: f.threads.get(id) });
  await tick();
  assert.equal(f.notices.length, 0);
  assert.equal(f.replies.length, 1);
});

test('子线程独跑时防休眠、空闲回收和优雅停止互相一致，最后一轮结束或断开会释放', async (t) => {
  const f = fixture(t);
  const before = keepAwakeState().live;
  const { server } = f;
  const a = f.child(), b = f.child();
  assert.equal(server.turns.size, 0);
  assert.equal(server.serverRequests.size, 0);
  assert.equal(keepAwakeState().live, before + 2);
  assert.equal(liveCodexChildren(), 2);
  assert.equal(busy(server), true);
  assert.equal(await server.stop(), false);
  assert.equal(retireAppServer(server.id), false);
  assert.deepEqual(await reapIdle(Date.now() + 86400_000), []);
  f.end(a);
  assert.equal(keepAwakeState().live, before + 1);
  f.end(b);
  assert.equal(keepAwakeState().live, before);
  assert.equal(busy(server), false);
  f.start(a, 'next');
  f.disconnect();
  assert.equal(keepAwakeState().live, before);
  assert.equal(liveCodexChildren(), 0);
  assert.equal(busy(server), false);
});

test('父轮已经结束的审批超时只中断对应子轮', async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const id = f.child();
  f.ask(0, id);
  await tick();
  assert.equal(f.cards().length, 1);
  t.mock.timers.tick(30 * 60_000 + 1);
  await tick();
  assert.deepEqual(f.interrupts, [{ threadId: id, turnId: 'turn' }]);
  assert.equal(f.cards().length, 0);
  assert.equal(f.reply(0).decision, 'decline');
});

test('父轮先结束时，仍在等待的子卡从父轮结束时才开始计时', async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { promise, resolve } = Promise.withResolvers();
  const gen = { sessionId: f.root, done: false, events: [], settled: promise };
  setCurrentGen(codexGenKey(f.ctx.key), gen);
  t.after(() => clearCurrentGenIfMatches(codexGenKey(f.ctx.key), gen));
  const id = f.child();
  f.ask(0, id);
  await tick();
  t.mock.timers.tick(60 * 60_000);
  await tick();
  assert.equal(f.cards().length, 1);
  gen.done = true;
  resolve();
  await tick();
  t.mock.timers.tick(30 * 60_000 - 1);
  await tick();
  assert.equal(f.cards().length, 1);
  t.mock.timers.tick(2);
  await tick();
  assert.equal(f.cards().length, 0);
  assert.deepEqual(f.interrupts, [{ threadId: id, turnId: 'turn' }]);
  assert.equal(f.reply(0).decision, 'decline');
});

test('成员失去权限即拒绝已点击但未交付的批准，不再发出新卡', async (t) => {
  const f = fixture(t, 'user');
  const first = f.child();
  f.ask(0, first);
  await tick();
  const [card] = f.cards();
  pendingQuestions.get(card.qid).settle({ decision: 'once' });
  users.setAgents('bob', ['claude']);
  t.after(() => users.setAgents('bob', ['claude', 'codex']));
  await tick();
  const second = f.child();
  f.ask(1, second);
  await tick();
  assert.deepEqual(f.replies.map((r) => r.result.decision), ['decline', 'decline']);
  assert.deepEqual(f.interrupts.map((r) => r.threadId), [first, second]);
  assert.equal(f.cards().length, 0);
});

test('共享号上撤回 ChatGPT 订阅，只停该成员在原进程的后代，服务账号和管理员继续', async (t) => {
  wireAccountLifecycle();
  const f = fixture(t, 'user', 'chatgpt');
  t.after(() => setPolicy({ member: { hostChatgpt: true } }));
  const bot = ctxOf('bot'), botSession = f.open(undefined, { ctx: bot });
  const adminSession = f.open(undefined, { ctx: f.admin });
  const scout = f.child(), helper = f.child(scout);
  const other = f.child(botSession, botSession), mine = f.child(adminSession, adminSession);
  // 子线程留在原号，父会话换过新的号。
  f.owners.set(f.root, { ...f.owners.get(f.root), accountId: 'cx-new' });
  f.ask(0, helper);
  f.ask(1, mine);
  f.ask(2, other, command, { cwd: bot.cwd });
  await tick();
  const waiting = (ctx, session) => agentPending(ctx, { session }).pending;
  assert.equal(f.cards().length, 1);
  setPolicy({ member: { hostChatgpt: false } });
  await tick();
  assert.deepEqual(new Set(f.interrupts.map((r) => r.threadId)), new Set([scout, helper]));
  assert.equal(f.cards().length, 0);
  assert.equal(f.reply(0).decision, 'decline');
  assert.equal(waiting(bot, botSession).length, 1);
  assert.equal(waiting(f.admin, adminSession).length, 1);
  assert.equal(f.server.ready, true);
  const late = f.child();
  await tick();
  assert.equal(f.interrupts.at(-1).threadId, late);
  pool.updateAccount(f.server.id, { shared: false });
  await tick();
  assert.equal(f.interrupts.at(-1).threadId, other);
  assert.equal(f.reply(2).decision, 'decline');
  assert.equal(waiting(f.admin, adminSession).length, 1);
  pendingQuestions.get(waiting(f.admin, adminSession)[0].qid).settle({ decision: 'once' });
  await tick();
  assert.equal(f.reply(1).decision, 'accept');
});

test('父会话的停止只影响本会话，停用成员则中断该成员其他会话，互不越界', async (t) => {
  const f = fixture(t, 'user');
  const other = f.open();
  const one = f.child(), two = f.child(other, other);
  f.ask(0, one);
  f.ask(1, two);
  await tick();
  assert.equal(await stopChildTurns(f.admin, f.root), 0);
  assert.equal(await stopChildTurns(f.ctx, f.root), 1);
  await tick();
  assert.equal(f.cards().length, 0);
  assert.equal(f.cards(other).length, 1);
  f.end(one);
  await endCodexForAccount({ key: f.ctx.key, reason: 'disabled' });
  await tick();
  assert.equal(f.cards(other).length, 0);
  assert.deepEqual(f.interrupts.map((r) => r.threadId), [one, two]);
  assert.equal(f.server.ready, true);
});

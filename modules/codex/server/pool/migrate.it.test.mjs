// 会话跨号迁移与撞线换号的真进程集成测（BRIDGE_CODEX_IT=1 才跑）。两个号各一个 home、各一个假 Responses 接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as accounts from './accounts.mjs';
import { createHome } from './homes.mjs';
import { migrateThread, findRollouts } from './migrate.mjs';
import { _setHostFactoryForTest, _resetHostsForTest, hostOf } from './hosts.mjs';
import { _resetLimitsForTest, cooling } from './limits.mjs';
import { getAppServer, removeAppServer } from '../runtime/instances.mjs';
import { startMockResponses, writeMockConfig, MOCK_ENV, mockText, mockReasoning } from '../testing/mock-responses.mjs';
import { runCodexChat } from '../agents/codex.mjs';
import * as codexHist from '../codex-history.mjs';
import { listTurns, queueAdd, revert } from '../threads/ops.mjs';
import { threadAccount } from '../ownership.mjs';
import { modelsFor, forgetCatalog } from '../models/catalog.mjs';
import { wakeSpeedCatalogs } from './wake.mjs';
import { onCodexTurnEnd } from '../tools/turn-hooks.mjs';
import { busTap } from '@bridge/core/runtime/bus.mjs';

const skip = process.env.BRIDGE_CODEX_IT === '1' ? false : '需要 BRIDGE_CODEX_IT=1 与本机 Codex';

async function twoAccounts(t, scripts) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'codex-mig-it-'));
  accounts._setRegistryFileForTest(path.join(dir, 'accounts.json'));
  _resetLimitsForTest();
  const ids = ['cx-mig-a', 'cx-mig-b'];
  const mocks = {};
  _setHostFactoryForTest((account) => getAppServer(account.id, { home: account.home, inherit: 'pool', env: MOCK_ENV, label: account.label }));
  for (const id of ids) {
    mocks[id] = await startMockResponses({ script: scripts[id] || null });
    const home = createHome(id);
    writeMockConfig(home, { baseUrl: mocks[id].baseUrl });
    writeFileSync(path.join(home, 'auth.json'), '{}');
    accounts.upsertAccount({ id, label: id, kind: 'chatgpt', home });
  }
  // 建线程的参数要问本机账号的记忆设置：不打桩会起真进程、读到真的 ~/.codex，测完也不退出
  const local = getAppServer('local');
  local.ensureStarted = async () => {};
  t.after(async () => {
    delete local.ensureStarted;
    for (const id of ids) { try { getAppServer(id).killSync(); } catch {} await removeAppServer(id, { graceful: false }); }
    _setHostFactoryForTest(null);
    _resetHostsForTest();
    _resetLimitsForTest();
    for (const m of Object.values(mocks)) await m.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const work = path.join(dir, 'work');
  mkdirSync(work, { recursive: true });
  return { dir, ids, mocks, work, home: (id) => accounts.getAccount(id).home };
}

const turn = (server, threadId, message, work) => server.runTurn({ message, threadId, cwd: work, sandbox: 'read-only', approvalPolicy: 'never', model: 'mock-model' });
const inputText = (body) => JSON.stringify(body?.input || []);

test('冷迁移剥掉推理、续聊带上历史；源号删掉线程；再迁回也能续', { skip, timeout: 180_000 }, async (t) => {
  const { mocks, work, home } = await twoAccounts(t, {
    'cx-mig-a': (body, n) => ({ items: [mockReasoning('想一想', 'ENC-A-' + n), mockText('A 的答复 ' + n)] }),
  });
  const A = hostOf('cx-mig-a');
  const r1 = await turn(A, undefined, '第一句', work);
  assert.equal(r1.status, 'completed', r1.errorMsg);
  const tid = r1.threadId;
  const srcFile = findRollouts(path.join(home('cx-mig-a'), 'sessions'), tid)[0];
  // 不等落盘直接迁：migrateThread 自己要等文件写稳，最后一轮的推理与答复都得在

  const m = await migrateThread({ threadId: tid, fromId: 'cx-mig-a', toId: 'cx-mig-b' });
  assert.ok(m.strippedReasoning);
  const moved = readFileSync(m.path, 'utf8');
  assert.doesNotMatch(moved, /ENC-A-/);
  assert.match(moved, /第一句/);
  const outline = (txt) => txt.split('\n').filter(Boolean).map((l) => { try { const o = JSON.parse(l); return `${o.type}:${o.payload?.type || ''}`; } catch { return l.slice(0, 60); } }).join(' | ');
  assert.match(moved, /A 的答复/, outline(moved));
  assert.ok(srcFile);
  assert.equal(findRollouts(path.join(home('cx-mig-a'), 'sessions'), tid).length, 0, '号池里的源号删掉线程（单写者）');

  const B = hostOf('cx-mig-b');
  const r2 = await turn(B, tid, '第二句', work);
  assert.equal(r2.status, 'completed', r2.errorMsg);
  assert.equal(r2.threadId, tid);
  const bodyB = mocks['cx-mig-b'].posts().at(-1).body;
  assert.match(inputText(bodyB), /第一句/);
  assert.match(inputText(bodyB), /A 的答复 \d/);
  assert.doesNotMatch(inputText(bodyB), /ENC-A-/);

  // 回迁：A 还在跑（热），线程已被删、不在内存里
  await migrateThread({ threadId: tid, fromId: 'cx-mig-b', toId: 'cx-mig-a' });
  const r3 = await turn(A, tid, '第三句', work);
  assert.equal(r3.status, 'completed', r3.errorMsg);
  const bodyA = mocks['cx-mig-a'].posts().at(-1).body;
  assert.match(inputText(bodyA), /第二句/);
});

function fakeRes() {
  const res = new EventEmitter();
  res.events = [];
  res.writableEnded = false;
  res.writeHead = (code) => { res.statusCode = code; };
  res.write = (chunk) => { for (const line of String(chunk).split('\n')) if (line.startsWith('data: ')) res.events.push(JSON.parse(line.slice(6))); };
  res.end = (body) => { res.writableEnded = true; if (body) res.body = body; };
  return res;
}

test('智能分派按速度选号：Plus 上已有会话改用 Ultrafast 时迁往 Pro，新会话直接选 Pro', { skip, timeout: 120_000 }, async (t) => {
  const answer = () => ({ items: [mockText('ok')] });
  const { dir, work, mocks, ids, home } = await twoAccounts(t, { 'cx-mig-a': answer, 'cx-mig-b': answer });
  const [plus, pro] = ids, model = 'gpt-6.2-sol';
  accounts.updateAccount('local', { disabled: true });
  accounts.setActive(plus);
  accounts.setRouterSettings({ enabled: true, strategy: 'smart' });
  t.after(() => ids.forEach(forgetCatalog));
  for (const id of ids) {
    const speeds = id === plus ? ['fast'] : ['fast', 'ultrafast'];
    const file = path.join(home(id), 'catalog.json'), cfg = path.join(home(id), 'config.toml');
    writeFileSync(file, JSON.stringify({ models: [{
      slug: model, display_name: model, description: '', default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'medium', description: '' }], shell_type: 'shell_command',
      visibility: 'list', supported_in_api: true, priority: 1, base_instructions: 'Test',
      supports_reasoning_summaries: false, support_verbosity: false, truncation_policy: { mode: 'tokens', limit: 10000 },
      supports_parallel_tool_calls: false, context_window: 100000, experimental_supported_tools: [],
      additional_speed_tiers: speeds, service_tiers: speeds.map(s => ({ id: s === 'fast' ? 'priority' : s, name: s, description: '' })),
    }] }));
    writeFileSync(cfg, `model_catalog_json = '${file}'\n` + readFileSync(cfg, 'utf8'));
  }
  const ctx = { kind: 'admin', key: 'speed-it', shell: false, cwd: work, codexHist: path.join(dir, 'hist') };
  await hostOf(plus).ensureStarted();
  await modelsFor(plus, { force: true });
  const waking = wakeSpeedCatalogs(ctx);
  assert.deepEqual(waking.ids, [pro]);
  await waking.done;
  async function send(message, codexServiceTier, sessionId) {
    const res = fakeRes();
    await runCodexChat({}, res, { message, sessionId, codexModel: model, codexEffort: 'medium', codexServiceTier,
      codexProject: { id: 'p1', name: 'p', path: work }, attachments: [], attachmentMeta: [], ctx });
    assert.ok(res.events.some(e => e.type === 'done'), JSON.stringify(res.events.filter(e => e.type === 'error')));
    return res.events.find(e => e.type === 'session');
  }
  const first = await send('first-on-plus', 'fast');
  assert.equal(first.accountId, plus);
  forgetCatalog(plus);
  const moved = await send('continue-on-pro', 'ultrafast', first.sessionId);
  assert.equal(moved.sessionId, first.sessionId);
  assert.equal(moved.accountId, pro);
  assert.equal(moved.serviceTier, 'ultrafast');
  const requests = id => mocks[id].posts().filter(p => p.body?.model === model);
  assert.ok(inputText(requests(pro)[0]?.body).includes('first-on-plus'), '已迁移的请求含上一轮的消息');
  const fresh = await send('new-on-pro', 'ultrafast');
  assert.equal(fresh.accountId, pro);
  assert.deepEqual(requests(plus).map(p => p.body.service_tier), ['priority']);
  assert.deepEqual(requests(pro).map(p => p.body.service_tier), ['ultrafast', 'ultrafast']);
});

test('撞线自动换号：A 报额度用尽 → 冷却 A、会话迁到 B 重跑，sidecar 记 B', { skip, timeout: 180_000 }, async (t) => {
  const { dir, work } = await twoAccounts(t, {
    'cx-mig-a': () => ({ status: 429, error: "You've hit your usage limit. Try again later.", errorType: 'usage_limit_reached', errorCode: 'usage_limit_reached' }),
    'cx-mig-b': () => ({ items: [mockText('B 接手了')] }),
  });
  accounts.updateAccount('local', { disabled: true });
  accounts.setRouterSettings({ enabled: true, strategy: 'primary', seamless: true });
  const hist = path.join(dir, 'hist');
  const ctx = { kind: 'admin', key: 'admin-mig-it', shell: false, cwd: work, codexHist: hist };
  const res = fakeRes();
  await runCodexChat({}, res, {
    message: '你好', codexModel: 'mock-model', codexEffort: 'medium',
    codexProject: { id: 'p1', name: 'p', path: work }, attachments: [], attachmentMeta: [], ctx,
  });
  const types = res.events.map((e) => e.type);
  const sw = res.events.find((e) => e.type === 'account-switch');
  assert.ok(sw, '应发 account-switch：' + types.join(','));
  assert.equal(sw.from, 'cx-mig-a');
  assert.equal(sw.to, 'cx-mig-b');
  const done = res.events.find((e) => e.type === 'done');
  assert.ok(done, '换号后这一轮应完成：' + JSON.stringify(res.events.filter((e) => e.type === 'error')));
  assert.equal(done.result, 'B 接手了');
  assert.ok(cooling('cx-mig-a'));
  assert.equal(codexHist.readThreadMeta(done.sessionId, hist).accountId, 'cx-mig-b');
});

const LIMIT = { status: 429, error: "You've hit your usage limit. Try again later.", errorType: 'usage_limit_reached', errorCode: 'usage_limit_reached' };
/** 开着自动换号、跑一条新会话；mid(sessionId, ctx) 在它跑着的时候调。 */
async function withQueue(t, script, mid, router = { enabled: true, strategy: 'primary', seamless: true }) {
  const env = await twoAccounts(t, { 'cx-mig-a': script, 'cx-mig-b': () => ({ items: [mockText('B 接手了')] }) });
  accounts.updateAccount('local', { disabled: true });
  accounts.setActive('cx-mig-a');
  accounts.setRouterSettings(router);
  const ctx = { kind: 'admin', key: 'admin-mig-q', shell: false, cwd: env.work, codexHist: path.join(env.dir, 'hist') };
  const res = fakeRes(), runs = [];
  t.after(busTap((key, ev) => { if (key === ctx.key && ev?.type === 'codex.run') runs.push(ev); }));
  await runCodexChat({}, res, {
    message: '甲', codexModel: 'mock-model', codexEffort: 'medium', codexProject: { id: 'p1', name: 'p', path: env.work }, attachments: [], attachmentMeta: [], ctx,
    onSession: (id) => { mid(id, ctx).catch((e) => runs.push({ error: e.message })); },
  });
  const sessionId = res.events.find((e) => e.type === 'session').sessionId;
  return { ...env, ctx, res, runs, sessionId, said: () => env.mocks['cx-mig-b'].posts().map((p) => inputText(p.body)).find((s) => s.includes('前面的消息')) || '', side: () => codexHist.loadConversation(sessionId, ctx.codexHist, { home: null, journal: true }).messages };
}
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('跑着的时候排了队、这一轮撞限额：排队的几条一起带到新号上，一条不丢，也不各报一次错', { skip, timeout: 180_000 }, async (t) => {
  const r = await withQueue(t, async () => ({ ...LIMIT, delayMs: 2500 }), async (id, ctx) => {
    await pause(600);
    for (const text of ['乙', '丙']) await queueAdd(ctx, { session: id, text }, { human: true });
  });
  assert.equal(r.res.events.find((e) => e.type === 'done')?.result, 'B 接手了', JSON.stringify(r.res.events.filter((e) => e.type === 'error')));
  assert.deepEqual(r.res.events.filter((e) => e.type === 'steer').map((e) => e.text), ['乙', '丙']);
  for (const text of ['甲', '乙', '丙', '前面的消息因为额度用尽没有完成']) assert.ok(r.said().includes(text), text);
  // 侧车和 Codex 的历史一条对一条：回退按条数截，错一位就会删掉不该删的
  assert.deepEqual(r.side().filter((m) => m.role === 'user').map((m) => m.text), ['甲', '乙', '丙']);
  assert.deepEqual([r.side().at(-1).text, r.side().at(-1).record.status], ['B 接手了', 'done']);
  assert.deepEqual(r.runs.filter((e) => e.error || e.source === 'codex'), []);
  const turns = [...(await listTurns(r.ctx, { session: r.sessionId })).turns].reverse(), third = turns.find((x) => JSON.stringify(x.items).includes('丙'));
  assert.equal(r.side().at(-1).record.turnId, third.id);
  await revert(r.ctx, { session: r.sessionId, beforeTurnId: third.id });
  assert.deepEqual(r.side().filter((m) => m.role === 'user').map((m) => m.text), ['甲', '乙']);
});

test('排队消息跟着撞限额、又没有号可换：各自照实报，一条不丢，侧车和历史一条对一条', { skip, timeout: 180_000 }, async (t) => {
  const r = await withQueue(t, async () => ({ ...LIMIT, delayMs: 1200 }), async (id, ctx) => {
    await pause(400);
    for (const text of ['乙', '丙']) await queueAdd(ctx, { session: id, text }, { human: true });
  }, { enabled: false });
  assert.ok(r.res.events.find((e) => e.type === 'error')?.limit);
  const end = Date.now() + 30_000;
  while (Date.now() < end && r.side().length < 6) await pause(100);
  assert.deepEqual(r.side().filter((m) => m.role === 'user').map((m) => m.text), ['甲', '乙', '丙']);
  assert.deepEqual(r.runs.filter((e) => e.source === 'codex' && e.live).length, 2);
});

test('只是一时的限流、排队的那条在原号上跑成了：不换号，它的结果不丢', { skip, timeout: 180_000 }, async (t) => {
  const r = await withQueue(t, (body) => (/乙/.test(inputText(body)) ? { items: [mockText('A 答了乙')], delayMs: 900 } : { ...LIMIT, delayMs: 1200 }), async (id, ctx) => {
    await pause(400);
    await queueAdd(ctx, { session: id, text: '乙' }, { human: true });
  });
  assert.equal(r.res.events.find((e) => e.type === 'error')?.limit?.accountId, 'cx-mig-a');
  const end = Date.now() + 30_000;
  while (Date.now() < end && r.side().length < 4) await pause(100);
  assert.deepEqual([r.side()[2].text, r.side()[3].text, threadAccount(r.sessionId)], ['乙', 'A 答了乙', 'cx-mig-a']);
  assert.deepEqual([r.runs.filter((e) => e.error), cooling('cx-mig-a')], [[], null]);
});

test('排队的那条自己跑起来以后撞限额：换到新号上自动接着跑，结果并进那一轮', { skip, timeout: 180_000 }, async (t) => {
  const ends = [];
  t.after(onCodexTurnEnd((ctx, gen, info) => { if (!gen.goesOn) ends.push(info.status); }));
  const r = await withQueue(t, (body) => (/乙/.test(inputText(body)) ? { ...LIMIT, delayMs: 500 } : { items: [mockText('A 答了甲')], delayMs: 2000 }), async (id, ctx) => {
    await pause(600);
    for (const text of ['乙', '丙']) await queueAdd(ctx, { session: id, text }, { human: true });
  });
  assert.equal(r.res.events.find((e) => e.type === 'done')?.result, 'A 答了甲');
  const end = Date.now() + 60_000;
  while (Date.now() < end && !/B 接手了/.test(r.side().at(-1).text)) await pause(200);
  assert.deepEqual(r.side().filter((m) => m.role === 'user').map((m) => m.text), ['甲', '乙', '丙']);
  assert.match(r.side()[3].text, /^\*（任务失败：/);
  assert.equal(r.side().at(-1).text, 'B 接手了');
  await pause(100);
  assert.deepEqual(ends, ['completed', 'completed'], '撞限额后接着跑的只在跑完时汇报一次');
  assert.equal(r.side().at(-1).record.status, 'done');
  assert.ok(r.said().includes('已换到另一个账号'));
  assert.equal(threadAccount(r.sessionId), 'cx-mig-b');
});

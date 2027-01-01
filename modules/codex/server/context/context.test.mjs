import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-context-'));
const dir = name => path.join(tmp, name);
Object.assign(process.env, { CODEX_HOME: dir('home'), BRIDGE_DATA_ROOT: dir('root'), VAULT_PATH: dir('work'),
  BRIDGE_NO_ROUTINES: '1', BRIDGE_CLAUDE_IN_CHROME: '0', BRIDGE_MODULES_SKIP: 'agy,dimensio,studio', CODEX_BIN: process.execPath });
for (const name of ['home', 'work', 'root']) mkdirSync(dir(name));
process.once('exit', () => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
await (await import('@bridge/core/modules/registry.mjs')).loadModules();
const { contextFor } = await import('@bridge/core/runtime/identity.mjs');
const { _setRegistryFileForTest, setPoolSettings } = await import('../pool/accounts.mjs');
const { _setHostFactoryForTest } = await import('../pool/hosts.mjs');
const { CodexAppServer } = await import('../runtime/turn.mjs');
const { claimThread } = await import('../ownership.mjs');
const hist = await import('../codex-history.mjs');
const { registerCodexHistoryRoutes } = await import('../routes/codex.mjs');
const { compactIfIdle, compact, queueAdd } = await import('../threads/ops.mjs');
const { compactStarting, beginCompact } = await import('./starting.mjs');
const { migrateThread } = await import('../pool/migrate.mjs');
const { streamCallbacks } = await import('../agents/codex/stream.mjs');
const { setAgentSwitch } = await import('@bridge/core/runtime/agent-status.mjs');
const { cacheEstimate, idleWindow, longChat } = await import('./cache.mjs');
const { cancelIdleCompact, scheduleIdleCompact } = await import('./idle.mjs');
const { previewParts, threadParts, recallTokens, dynamicToolTokens } = await import('./parts.mjs');
const { threadTooling } = await import('../tools/index.mjs');
const { normalizeContextUsage } = await import('../codex-usage.mjs');
const { noteDraftContext } = await import('../draft-context.mjs');
const who = { kind: 'admin', user: null }, ctx = contextFor(who);
const sid = '0a0a0a0a-1111-4222-8333-000000000001';
const server = new CodexAppServer();
_setRegistryFileForTest(dir('accounts.json'));
_setHostFactoryForTest(() => server);
server.ensureStarted = async () => {};
const update = patch => setPoolSettings({ behavior: patch });
const turnId = 'abc';
const usage = { usedTokens: 144000, cacheTtlMin: 30, baseTokens: 33000, updatedAt: Date.now() };
const gen = { source: 'chat', accountId: 'local', sessionId: sid, turnId, events: [
  { type: 'context-usage', contextUsage: usage }, { type: 'done', status: 'completed' },
] };

test('预热首轮与重载后的工具开销都用原清单，无需向成员返回提示原文', async () => {
  const tools = [{ type: 'namespace', name: 'bridge', tools: [{ name: 'call', description: 'old'.repeat(40), inputSchema: {} }] }];
  const app = new CodexAppServer({ home: dir('home') });
  app.ensureStarted = async () => {};
  app.request = async method => {
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: sid } };
    if (method !== 'turn/start') throw new Error(method);
    setImmediate(() => {
      app._handleNotification('thread/tokenUsage/updated', { threadId: sid, turnId, tokenUsage: { last: { totalTokens: 30000 } } });
      app._handleNotification('turn/completed', { threadId: sid, turn: { id: turnId, status: 'completed' } });
    });
    return { turn: { id: turnId } };
  };
  await app.loadThread(null, { thread: { params: { dynamicTools: tools } } });
  const run = thread => app.runTurn({ message: '问', threadId: sid, thread });
  const fresh = await run({ params: {}, blocks: [] });
  assert.equal(fresh.contextUsage.parts.tools, dynamicToolTokens(tools));
  app.loadedThreads.clear();
  app.threadToolTokens.clear();
  const folder = path.join(app.home, 'sessions');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'rollout-2026-12-27T12-00-00-' + sid + '.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: sid, dynamic_tools: tools } }) + '\n');
  const resumed = await threadTooling({ ...ctx, key: 'u:test', kind: 'user' }, {
    cwd: dir('work'), server: app, tooling: 'hub1', resume: true, threadId: sid,
  });
  assert.equal(resumed.params.dynamicTools, undefined);
  const out = await run(resumed);
  assert.equal(out.contextUsage.parts.tools, dynamicToolTokens(tools));
  assert.doesNotMatch(JSON.stringify(out.contextUsage), /oldold/);
});

test('只计已装入的段和工具，不把开关目录、召回内容或缓存命中重复计入', () => {
  const parts = previewParts({ segs: [
    { id: 'cxTools', tokens: 1 }, { id: 'cxSkills', tokens: 2 }, { id: 'extensions', tokens: 3 },
    { id: 'memory', tokens: 4 }, { kind: 'mem', tokens: 5 }, { kind: 'body', tokens: 6 },
    { id: 'cxProject', tokens: 7 }], toolTokens: 8, sections: [{ id: 'memory', tokens: 4 }] });
  assert.deepEqual(parts, { tools: 9, skills: 5, memory: 9, instructions: 13 });
  const fallback = threadParts({ blocks: [[['memory', '忘记这段记忆'], ['extensions', '技能文字']]],
    preset: { off: ['memory'] }, params: { developerInstructions: '技能文字', dynamicTools: [{ name: 'private-tool' }] } });
  assert.equal(fallback.memory, 0);
  assert.ok(fallback.tools > 0 && fallback.skills > 0);
  assert.doesNotMatch(JSON.stringify(fallback), /private-tool|技能文字/);
  assert.equal(recallTokens({ 'bridge.codexMemories': { value: '记忆' }, 'bridge.memory': { value: '共享' }, other: { value: '不重复' } }), 4);
  assert.equal(normalizeContextUsage({ last: { totalTokens: 70, inputTokens: 60, cachedInputTokens: 90 } }).cachedInputTokens, 60);
  assert.equal(normalizeContextUsage({ last: { totalTokens: 70 } }).cachedInputTokens, null);
});

test('同一账号和预设复用本机预览，已测总量仍有分类，越权不触发预览', async () => {
  let calls = 0, url;
  server.request = async (method, params) => {
    if (method === 'thread/start') {
      calls++;
      assert.equal(params.ephemeral, true);
      url = params.config['model_providers.bridge_preview'].base_url;
      assert.match(url, /^http:\/\/127\.0\.0\.1:/);
      return { thread: { id: 'preview' } };
    }
    if (method === 'turn/start') {
      const msg = text => ({ type: 'message', content: [{ text }] });
      const input = [msg('[[bridge:notes]]'), msg('<skills_instructions>私有技能</skills_instructions>'),
        { type: 'additional_tools', tools: [{ name: 'private-tool' }] }, msg('.')];
      await (await fetch(url, { method: 'POST', body: JSON.stringify({ instructions: '[[bridge:body]]', input }) })).text();
    }
    return {};
  };
  const routes = new Map();
  registerCodexHistoryRoutes({ on: (method, p, fn) => routes.set(p, fn) }, { identify: () => who });
  const get = async id => {
    let status, body;
    const req = Readable.from([Buffer.from(JSON.stringify({ sessionId: id, breakdown: true }))]);
    await routes.get('/api/codex/draft-context')(req, { writeHead(code) { status = code; }, end(data) { body = JSON.parse(data); } });
    return { status, ...body };
  };
  assert.equal((await get(sid)).status, 404);
  assert.equal(calls, 0);
  hist.ensureConversation(sid, ctx.codexHist, { projectId: 'projectless', workspacePath: dir('work'), accountId: 'local', model: 'gpt-6.3-astra' });
  claimThread(ctx, sid, 'local');
  noteDraftContext(ctx, { model: 'gpt-6.3-astra', message: '甲', usage: { inputTokens: 10001 } });
  const a = await get(sid), b = await get(sid);
  assert.equal(a.status, 200);
  assert.ok(a.context?.parts?.tools > 0 && a.context.parts.skills > 0, JSON.stringify(a));
  assert.equal(a.context.measured, true);
  assert.equal(a.context.used, 10000);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(a), /private-tool|私有技能/);
});

test('按模型库估计，短缓存留四分之一，长缓存留六分钟，仅对话量足够时压缩', () => {
  assert.equal(cacheEstimate(ctx, 'gpt-6.3-astra').cacheTtlMin, 30);
  const hub = (upstream, cacheTtl) => cacheEstimate(ctx, 'h0123456789/gpt-6', () => ({
    spec: { cacheTtl }, model: 'gpt-6', service: { upstream },
  }));
  assert.ok(hub('127.0.0.1', 30).cacheDisabled);
  assert.ok(hub('localhost').cacheDisabled);
  assert.ok(hub('api.openai.com', 0).cacheDisabled);
  assert.equal(hub('api.openai.com', 120).cacheTtlMin, 120);
  assert.equal(idleWindow(usage, '5').at - usage.updatedAt, 225000);
  assert.equal(idleWindow(usage, 'auto').at - usage.updatedAt, 24 * 60_000);
  assert.equal(idleWindow({ ...usage, cacheDisabled: true }, '5'), null);
  assert.equal(longChat({ ...usage, baseTokens: 129000 }), false);
  assert.equal(longChat(usage), true);
});

test('默认不发请求，显式开启只安排一次，切换设置、开始新轮和已停止轮次均不压缩', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: usage.updatedAt });
  let calls = 0;
  const schedule = (g = gen, c = ctx) => scheduleIdleCompact(c, g, () => ++calls);
  assert.equal(schedule(), false);
  update({ cacheExpiry: 'compact', cacheMinutes: '5' });
  assert.equal(schedule({ ...gen, abort: { signal: { aborted: true } } }), false);
  assert.equal(schedule({ ...gen, events: [...gen.events, { type: 'interrupted' }] }), false);
  assert.equal(schedule({ ...gen, source: 'codex' }), false);
  assert.equal(schedule(gen, { ...ctx, kind: 'user' }), false);
  assert.ok(schedule());
  update({ cacheMinutes: '10' });
  update({ cacheMinutes: '5' });
  t.mock.timers.tick(5000);
  assert.ok(schedule());
  cancelIdleCompact(ctx, sid);
  t.mock.timers.tick(220000);
  assert.equal(calls, 0);
  const fresh = { ...gen, events: [{ type: 'context-usage', contextUsage: { ...usage, updatedAt: Date.now() } }, gen.events.at(-1)] };
  assert.ok(schedule(fresh) && schedule(fresh));
  t.mock.timers.tick(225000);
  await Promise.resolve();
  assert.equal(calls, 1);
  update({ cacheExpiry: 'hint' });
});

test('载入前检查全部分页，即使本进程错过了子线程的开始事件', async () => {
  const app = new CodexAppServer();
  app.request = async (method, p) => {
    if (method === 'thread/backgroundTerminals/list') return { data: [] };
    if (!p.cursor) return { data: [], nextCursor: 'next' };
    return { data: [{ id: 'nested', parentThreadId: sid, status: { type: 'active' } }] };
  };
  assert.ok(await app._threadBusy(sid));
});

test('续聊和排队轮的直播用量继承首轮开销，刷新前后预警一致', () => {
  hist.ensureConversation(sid, ctx.codexHist, { projectId: 'projectless', workspacePath: dir('work'), accountId: 'local', model: 'gpt-6.3-astra' });
  hist.appendTurn(sid, '问', '答', ctx.codexHist, { record: { turnId, status: 'done' }, contextUsage: { ...usage, parts: { tools: 2000 } } });
  for (const meta of [{ model: 'gpt-6.3-astra' }, { adopted: true }]) {
    const events = [];
    const { callbacks } = streamCallbacks({ ctx, meta, gen, send: e => events.push(e) });
    callbacks.onUsage({ usedTokens: 35000, updatedAt: Date.now() });
    const u = events[0].contextUsage;
    assert.deepEqual([u.baseTokens, u.parts.tools, u.cacheTtlMin], [33000, 2000, 30]);
  }
});

test('原生空闲压缩复核运行、归档与竞争，压缩结果保存不追加聊天消息', async () => {
  const entry = { ctx, sid, account: 'local', turnId, updatedAt: usage.updatedAt };
  const calls = [];
  hist.ensureConversation(sid, ctx.codexHist, { projectId: 'projectless', workspacePath: dir('work'), accountId: 'local' });
  hist.appendTurn(sid, '新问', '新答', ctx.codexHist, { record: { turnId, status: 'done' }, contextUsage: usage });
  const count = hist.loadConversation(sid, ctx.codexHist, { home: null }).messages.length;
  claimThread(ctx, sid, 'local');
  let queued = false, goal = false;
  server.request = async method => {
    if (method === 'thread/queue/list') return { data: queued ? [{ id: 'q' }] : [] };
    if (method === 'thread/goal/get') return { goal: goal ? { status: 'active' } : null };
    if (method === 'account/read') return {};
    calls.push(method);
    return {};
  };
  server.ready = true;
  server.loadedThreads.add(sid);
  server.holds.set(sid, true);
  assert.equal(await compactIfIdle(entry, () => true), false);
  server.holds.delete(sid);
  hist.setArchived(sid, ctx.codexHist, true);
  assert.equal(await compactIfIdle(entry, () => true), false);
  hist.setArchived(sid, ctx.codexHist, false);
  let current = true;
  server._threadBusy = async () => { current = false; return false; };
  assert.equal(await compactIfIdle(entry, () => current), false);
  setAgentSwitch('codex', false);
  assert.equal(await compactIfIdle(entry, () => true), false);
  setAgentSwitch('codex', true);
  queued = true;
  assert.equal(await compactIfIdle(entry, () => true), false);
  queued = false; goal = true;
  assert.equal(await compactIfIdle(entry, () => true), false);
  goal = false;
  const { release } = beginCompact(server, sid);
  assert.equal(await compactIfIdle(entry, () => true), false);
  release();
  assert.equal(await compactIfIdle(entry, () => true), true);
  assert.ok(compactStarting(sid));
  await assert.rejects(compact(ctx, { session: sid }), { status: 409 });
  await assert.rejects(migrateThread({ threadId: sid, fromId: 'local', toId: 'other' }), { status: 409 });
  server.onUnsolicitedTurn = null;
  server._handleNotification('turn/started', { threadId: sid, turn: { id: 'compact' } });
  assert.equal(compactStarting(sid), false);
  assert.deepEqual(calls, ['thread/compact/start']);
  hist.saveCompactedUsage(sid, ctx.codexHist, { usedTokens: 12345, updatedAt: usage.updatedAt + 1 });
  assert.equal(hist.stillIdle(sid, ctx.codexHist, entry), false);
  const r = hist.loadConversation(sid, ctx.codexHist, { home: null });
  assert.equal(r.messages.length, count);
  assert.equal(r.contextUsage.usedTokens, 12345);
  assert.equal(hist.listConversations(ctx.codexHist, { inbox: true }).find(s => s.id === sid).compactedUsage.usedTokens, 12345);
});

test('排队已准入但回包未到时取消空闲压缩，压缩已发起时仍可排队且不另起一轮', async t => {
  const id = '0a0a0a0a-1111-4222-8333-000000000009';
  const app = new CodexAppServer(), calls = [];
  _setHostFactoryForTest(() => app);
  t.after(() => {
    cancelIdleCompact(ctx, id);
    _setHostFactoryForTest(() => server);
    update({ cacheExpiry: 'hint' });
  });
  hist.ensureConversation(id, ctx.codexHist, { projectId: 'projectless', workspacePath: dir('work'), accountId: 'local' });
  hist.appendTurn(id, '问', '答', ctx.codexHist, { record: { turnId, status: 'done' }, contextUsage: usage });
  claimThread(ctx, id, 'local');
  app.ready = true;
  app.loadedThreads.add(id);
  app._threadBusy = async () => false;
  const goal = Promise.withResolvers(), checked = Promise.withResolvers();
  const add = Promise.withResolvers(), accepted = Promise.withResolvers();
  app.request = async (method, p) => {
    if (method === 'account/read') return {};
    calls.push(method);
    if (method === 'thread/queue/list') return { data: [] };
    if (method === 'thread/goal/get') { goal.resolve(); await checked.promise; return { goal: null }; }
    if (method === 'thread/queue/add') {
      add.resolve();
      await accepted.promise;
      return { queuedSubmission: { id: 'q', input: p.input } };
    }
    return {};
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: usage.updatedAt });
  update({ cacheExpiry: 'compact', cacheMinutes: '5' });
  let idle;
  assert.ok(scheduleIdleCompact(ctx, { ...gen, sessionId: id }, (entry, valid) => (idle = compactIfIdle(entry, valid))));
  t.mock.timers.tick(225000);
  await goal.promise;
  const queued = queueAdd(ctx, { session: id, text: '下一件' }, { human: true });
  await add.promise;
  checked.resolve();
  assert.equal(await idle, false);
  accepted.resolve();
  assert.ok((await queued).ok);
  assert.deepEqual(calls, ['thread/queue/list', 'thread/goal/get', 'thread/queue/add', 'thread/queue/start']);
  calls.length = 0;
  const claim = beginCompact(app, id);
  t.after(claim.release);
  assert.ok((await queueAdd(ctx, { session: id, text: '再下一件' })).ok);
  assert.deepEqual(calls, ['thread/queue/add']);
});

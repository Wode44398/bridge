// 临时 CODEX_HOME + 本机模拟 Responses。直接核对模型请求、原生历史、Bridge 侧车和重复操作。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import * as hist from '../codex-history.mjs';
import { continueText } from '../agents/codex/continue-text.mjs';
import { claimThread, ownsThread, threadKnown, _resetOwnershipForTest } from '../ownership.mjs';
import { _setRegistryFileForTest, upsertAccount, registryDir } from '../pool/accounts.mjs';
import { _setHostFactoryForTest, _resetHostsForTest } from '../pool/hosts.mjs';
import { registerVirtualAccount } from '../pool/index.mjs';
import { findRollouts } from '../pool/homes.mjs';
import { setAgentsPending, records } from '../recovery/state.mjs';
import { startHarness } from '../testing/app-server-harness.mjs';
import { mockText, mockFunctionCall } from '../testing/mock-responses.mjs';
import { threadSpec } from '../tools/hub.mjs';
import { threadTooling, toolCallHandler, turnContext, canDispatchExternal } from '../tools/index.mjs';
import { listTurns, toolsStatus, upgradeTools, threadOf } from './ops.mjs';

const options = { skip: process.env.BRIDGE_CODEX_IT !== '1' && '需 BRIDGE_CODEX_IT=1', timeout: 90_000 };
const account = 'cx-update-it';
async function fixture(t, { member = false, viaHub = false, legacy = false } = {}) {
  const h = await startHarness();
  t.after(async () => { _setHostFactoryForTest(null); _resetHostsForTest(); await h.cleanup(); });
  const { root, home, client, workDir: cwd } = h;
  _setRegistryFileForTest(path.join(root, 'pool', 'accounts.json'));
  _setHostFactoryForTest(() => client);
  upsertAccount({ id: account, label: 'test', kind: 'apikey', home, shared: true });
  const ctx = {
    kind: member ? 'user' : 'admin', key: member ? 'u:update' : 'admin', user: member ? { id: 'update' } : null,
    shell: !member, cwd, codexHist: path.join(root, 'history'), codexProjects: path.join(root, 'projects.json'),
  };
  const accountId = viaHub ? 'hub' : account;
  if (viaHub) registerVirtualAccount('hub', () => ({ accountId, server: client, home }));
  const current = await threadSpec(ctx, { cwd, viaHub });
  const bridge = structuredClone(current.dynamicTools.find(n => n.name === 'bridge'));
  bridge.tools.find(t => t.name === 'manual').inputSchema.properties = {};
  const dynamicTools = legacy ? [] : [bridge, { type: 'namespace', name: 'bridge_old', description: 'old', tools: [
    { type: 'function', name: 'expired', description: 'old', inputSchema: { type: 'object', properties: {} } },
  ] }];
  const base = { cwd, approvalPolicy: 'on-request', sandbox: 'read-only', model: 'mock-model', timeoutMs: 20_000 };
  const r = await client.runTurn({ ...base, message: 'source text', thread: { params: { dynamicTools } } });
  assert.equal(r.status, 'completed', r.errorMsg);
  const session = r.threadId;
  claimThread(ctx, session, accountId);
  hist.ensureConversation(session, ctx.codexHist, { ...base, accountId, tooling: legacy ? null : 'hub1', titleHint: 'source' });
  const oldTurns = (await listTurns(ctx, { session })).turns;
  const file = (await client.request('thread/read', { threadId: session })).thread.path;
  const img = path.join(home, 'generated_images', session, 'test.png');
  mkdirSync(path.dirname(img), { recursive: true });
  writeFileSync(img, 'example');
  hist.appendTurn(session, 'source text', r.text, ctx.codexHist, {
    record: { turnId: oldTurns[0].id, status: 'done' },
    assistantAttachments: [{ source: 'generated', name: 'test.png', kind: 'image', path: img }],
  });
  return { ...h, ctx, base, session, file, oldTurns, accountId };
}

test('老线程、认领轮按需取新版工具参数，热线程不卸载，调用和历史保留真实工具名', options, async t => {
  const { client, ctx, session, mock, base, accountId } = await fixture(t);
  assert.equal(await canDispatchExternal(ctx, threadOf(ctx, session)), true);
  const setup = await threadTooling(ctx, { server: client, threadId: session, tooling: 'hub1', resume: true, cwd: ctx.cwd });
  assert.equal(setup.params.dynamicTools, undefined);
  assert.equal(setup.tooling, 'hub2');
  assert.equal(setup.updates.updated, 1);
  assert.equal(setup.updates.removed, 1);
  const requests = [], request = client.request.bind(client);
  client.request = async (method, ...args) => { requests.push(method); return request(method, ...args); };
  for (const source of ['chat', 'codex']) {
    const gen = { source, sessionId: session, accountId, ctxKey: ctx.key, cwd: ctx.cwd, approvalPolicy: 'on-request', abort: new AbortController() };
    const turn = source === 'chat' ? { additionalContext: turnContext(ctx, gen, setup.tooling, setup.updates) } : {};
    let seen = false;
    mock.setScript(() => {
      if (seen) return { items: [mockText('answer')] };
      seen = true;
      const args = { name: 'bridge.manual', input: { topic: 'ops' } };
      return { items: [mockFunctionCall('call', { op: 'codex.tools.call', args }, 'call_' + source, { namespace: 'bridge' })] };
    });
    const result = await client.runTurn({ ...base, turn, message: 'use updated tool', threadId: session, thread: setup, onServerRequest: toolCallHandler(ctx, () => gen) });
    assert.equal(result.status, 'completed', result.errorMsg);
    const body = JSON.stringify(mock.posts().at(-1).body.input);
    assert.match(body, /routines\.list/);
    if (source === 'chat') assert.match(body, /codex\.tools\.describe/);
    const turnItems = (await listTurns(ctx, { session })).turns[0].items;
    assert.ok(turnItems.some(i => i.namespace === 'bridge' && i.tool === 'manual'));
  }
  assert.equal(requests.some(m => ['thread/unsubscribe', 'thread/resume', 'thread/start'].includes(m)), false);
});

test('独立分支保留原生历史和生成图，重启后可续；重试复用、归档后不复用过期分支', options, async t => {
  const { client, home, session, ctx, base, file, mock, oldTurns } = await fixture(t);
  const old = readFileSync(file);
  const check = await toolsStatus(ctx, { session });
  assert.ok(check.canUpgrade && check.added > 0 && check.updated === 1 && check.removed === 1);
  const [a, b] = await Promise.all([upgradeTools(ctx, { session }), upgradeTools(ctx, { session })]);
  assert.equal(a.sessionId, b.sessionId);
  assert.notEqual(a.sessionId, session);
  assert.equal((await toolsStatus(ctx, { session: a.sessionId })).changed, false);
  assert.equal((await upgradeTools(ctx, { session: a.sessionId })).sessionId, a.sessionId);
  assert.equal((await toolsStatus(ctx, { session })).existingSessionId, a.sessionId);
  assert.equal(hist.hasForkHistory(session, a.sessionId, ctx.codexHist), true);
  const img = hist.loadConversation(a.sessionId, ctx.codexHist, { home: null }).messages[1].attachments[0];
  assert.equal(img.path, path.join(home, 'generated_images', a.sessionId, 'test.png'));
  assert.equal(readFileSync(img.path, 'utf8'), 'example');
  assert.equal(hist.setArchived(a.sessionId, ctx.codexHist, true), true);
  const c = await upgradeTools(ctx, { session });
  assert.notEqual(c.sessionId, a.sessionId);
  _resetOwnershipForTest();
  assert.equal((await upgradeTools(ctx, { session })).sessionId, c.sessionId);
  assert.equal((await listTurns(ctx, { session: c.sessionId })).turns[0].items.length, oldTurns[0].items.length);
  assert.deepEqual(readFileSync(file), old);
  assert.equal(mock.posts().length, 1);
  await client.stop({ graceful: true });
  const r = await client.runTurn({ ...base, threadId: c.sessionId, message: 'after restart' });
  assert.equal(r.status, 'completed', r.errorMsg);
  const next = mock.posts().at(-1).body;
  assert.match(JSON.stringify(next.input), /source text/);
  assert.ok(next.tools.some(t => t.name === 'bridge_workspace'));
  assert.ok(!next.tools.some(t => t.name === 'bridge_old'));
});

test('成员早期会话和模型中心在各自权限范围内更新，无 bridge.call 仍能分叉', options, async t => {
  const { client, ctx, session, base, mock } = await fixture(t, { member: true, viaHub: true, legacy: true });
  await assert.rejects(toolsStatus({ ...ctx, key: 'u:other' }, { session }), { status: 404 });
  const { sessionId } = await upgradeTools(ctx, { session });
  assert.ok(ownsThread(ctx, sessionId));
  assert.equal(hist.readThreadMeta(sessionId, ctx.codexHist).tooling, 'hub1');
  assert.equal(await canDispatchExternal(ctx, threadOf(ctx, sessionId)), false);
  const r = await client.runTurn({ ...base, threadId: sessionId, message: 'member' });
  assert.equal(r.status, 'completed', r.errorMsg);
  const names = mock.posts().at(-1).body.tools.map(t => t.name);
  assert.ok(names.includes('bridge'));
  assert.ok(!names.some(n => ['bridge_agents', 'bridge_terminal', 'bridge_sessions', 'bridge_project'].includes(n)));
});

test('没有 nativeId 的旧会话允许后一段为合成续跑，拒绝遗漏新的真实用户消息', options, async t => {
  const { client, ctx, session, base } = await fixture(t);
  const say = message => client.runTurn({ ...base, threadId: session, message });
  assert.equal((await say(continueText({ why: 'limit', moved: true }))).status, 'completed');
  const r = await upgradeTools(ctx, { session });
  assert.equal((await listTurns(ctx, { session: r.sessionId })).turns.length, 2);
  assert.equal((await say('下一条真实消息')).status, 'completed');
  await assert.rejects(upgradeTools(ctx, { session }), /核对/);
  assert.equal(hist.listConversations(ctx.codexHist).length, 2);
});

test('提问、待续、子审批、排队和未落盘的末轮不能更新；台账写失败回收新文件，不影响原会话', options, async t => {
  const { session, ctx, client, mock, home, file } = await fixture(t);
  const old = readFileSync(file);
  client.holds.set(session, {});
  assert.equal((await toolsStatus(ctx, { session })).canUpgrade, false);
  client.holds.delete(session);
  records.set(session, { sessionId: session, key: ctx.key, reason: 'restart' });
  await assert.rejects(upgradeTools(ctx, { session }), /运行/);
  records.delete(session);
  setAgentsPending(ctx, session, true);
  await assert.rejects(upgradeTools(ctx, { session }), /子智能体/);
  setAgentsPending(ctx, session, false);
  // 部分原生版本在空闲时立即从队列取走新消息，固定队列快照以覆盖「尚未开轮」的窗口。
  const request = client.request.bind(client);
  client.request = (method, ...args) => method === 'thread/queue/list' ? { data: [{ id: 'pending' }] } : request(method, ...args);
  try { await assert.rejects(upgradeTools(ctx, { session }), /排队/); }
  finally { client.request = request; }
  const created = [], load = client.loadThread.bind(client);
  client.loadThread = (id, opts) => { created.push(id); return load(id, opts); };
  const sidecar = path.join(ctx.codexHist, session + '.json');
  const data = JSON.parse(readFileSync(sidecar));
  writeFileSync(sidecar, JSON.stringify({ ...data, turns: [...data.turns, { role: 'assistant', record: { turnId: 'pending' } }] }));
  await assert.rejects(upgradeTools(ctx, { session }), /核对/);
  writeFileSync(sidecar, JSON.stringify(data));
  const block = path.join(registryDir(), 'threads.json.tmp');
  mkdirSync(block);
  await assert.rejects(upgradeTools(ctx, { session }), /保存分支/);
  rmdirSync(block);
  assert.equal(created.length, 2);
  for (const id of created) {
    assert.equal(threadKnown(id), false);
    assert.equal(hist.owns(id, ctx.codexHist), false);
    assert.equal(findRollouts(path.join(home, 'sessions'), id).length, 0);
    assert.equal(existsSync(path.join(home, 'generated_images', id, 'test.png')), false);
    assert.equal(client.loadedThreads.has(id), false);
  }
  assert.equal(mock.posts().length, 1);
  assert.deepEqual(readFileSync(file), old);
  assert.ok((await upgradeTools(ctx, { session })).changed);
});

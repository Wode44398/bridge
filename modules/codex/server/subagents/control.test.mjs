import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const dir = mkdtempSync(path.join(os.tmpdir(), 'cx-child-control-'));
Object.assign(process.env, {
  BRIDGE_DATA_ROOT: dir, BRIDGE_USERS_ROOT: path.join(dir, 'users'), CODEX_HOME: path.join(dir, 'home'),
  BRIDGE_MODULES_SKIP: 'agy,studio,dimensio', CODEX_BIN: process.execPath,
});
writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 1, vaultPath: dir, token: 'codex-child-test' }));
const { loadModules } = await import('@bridge/core/modules/registry.mjs');
await loadModules();
const { contextFor, INTERNAL_IDENTITY } = await import('@bridge/core/runtime/identity.mjs');
const { setEffectiveToken } = await import('@bridge/core/runtime/user-only.mjs');
const { createAgentKey } = await import('@bridge/core/users.mjs');
const { _setHostFactoryForTest, _resetHostsForTest } = await import('../pool/hosts.mjs');
const { claimThread } = await import('../ownership.mjs');
const { ensureConversation } = await import('../codex-history.mjs');
const { createProject } = await import('../codex-projects.mjs');
const { _setRunnerForTest } = await import('../tools/deliver.mjs');
const { AgentLive } = await import('./live.mjs');
const { hasActiveChildren } = await import('./index.mjs');
const { selection, checkpoint } = await import('./checkpoint.mjs');
const { registerCodexSubagentRoutes } = await import('../routes/subagents.mjs');

after(() => {
  _setHostFactoryForTest(null);
  _resetHostsForTest();
  _setRunnerForTest(null);
  setEffectiveToken(null);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const session = randomUUID(), other = randomUUID(), child = randomUUID(), nested = randomUUID(), sibling = randomUUID();
const admin = { kind: 'admin' }, ctx = contextFor(admin);
const project = createProject(ctx.codexProjects, ctx, { path: dir });
for (const id of [session, other]) {
  ensureConversation(id, ctx.codexHist, { titleHint: '测试', projectId: project.id, accountId: 'local' });
  assert.ok(claimThread(ctx, id, 'local'));
}

const routes = new Map();
registerCodexSubagentRoutes({ on: (method, name, fn) => routes.set(method + ' ' + name, fn) }, { identify: req => req.who });
async function call(name, body, who = admin, credentials = {}) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = {};
  req.who = who;
  Object.assign(req, credentials);
  const data = {};
  await routes.get('POST /api/codex/subagents/' + name)(req, {
    writeHead(status) { this.headersSent = true; data.status = status; },
    end(raw) { data.body = raw?.startsWith('{') ? JSON.parse(raw) : raw; },
  });
  return data;
}

function setup() {
  const ids = [[child, session], [nested, child], [sibling, other]];
  const all = new Map(ids.map(([id, parentThreadId]) => [id, { id, sessionId: id, parentThreadId, status: { type: 'idle' }, updatedAt: 1 }]));
  const interrupted = [];
  const server = {
    id: randomUUID(), ready: true, subscribe() {}, runningThreads: new Set(), turns: new Map(), holds: new Map(), agentLive: new AgentLive(),
    latest: { id: randomUUID(), status: 'interrupted' },
    async request(method, { threadId, turnId }) {
      switch (method) {
        case 'thread/list': return { data: [...all.values()] };
        case 'thread/turns/list': return { data: [{ ...this.latest }] };
        case 'thread/read': return { thread: all.get(threadId) };
        case 'turn/interrupt': interrupted.push({ threadId, turnId }); return {};
        default: assert.fail(method);
      }
    },
    start(id) {
      const turn = { id: randomUUID() };
      this.runningThreads.add(id);
      this.agentLive.note('turn/started', { threadId: id, turn });
      return turn.id;
    },
  };
  _setHostFactoryForTest(() => server);
  return { server, all, interrupted };
}

test('仅能停止有权限的指定会话下的指定轮次，不能停止父轮、其他会话、已复用的子线程', async () => {
  const { server, interrupted, all } = setup();
  const current = server.start(nested);
  const request = { session, agent: nested, expectedTurnId: current };
  assert.equal((await call('stop', request, { kind: 'share' })).status, 401);
  assert.equal((await call('stop', request, { kind: 'snap', token: 't', dir })).status, 403);
  assert.equal((await call('stop', null)).status, 400);
  assert.equal((await call('stop', { ...request, session: other })).status, 404);
  for (const agent of [session, other, sibling, 'not-an-id']) {
    assert.equal((await call('stop', { session, agent, expectedTurnId: server.start(agent) })).status, 404);
  }
  all.get(child).parentThreadId = nested;
  assert.equal((await call('stop', request)).status, 404, '父级循环');
  all.get(child).parentThreadId = session;
  server.turns.set(nested, {});
  assert.equal((await call('stop', request)).status, 409, '已被普通会话接管');
  server.turns.delete(nested);
  const turnId = server.start(nested);
  assert.equal((await call('stop', request)).body.code, 'agent-changed');
  assert.equal((await call('stop', { session, agent: nested })).status, 409);
  assert.deepEqual(interrupted, []);
  assert.equal((await call('stop', { ...request, expectedTurnId: turnId })).status, 200);
  assert.deepEqual(interrupted, [{ threadId: nested, turnId }]);
});

test('续跑按真实末轮状态重新确认，拒绝跨会话、并发重复、已完成和过时请求', async () => {
  const { server } = setup(), starts = [];
  _setRunnerForTest(async o => { starts.push(o); o.onGen({ events: [], sessionId: session }); o.onSession(o.sessionId); o.onTurnStarted(randomUUID()); });
  const row = { id: child, status: 'stopped', no: 65, turnId: server.latest.id };
  const payload = { session, agents: [row] };
  assert.equal((await call('resume', { ...payload, session: other })).status, 404);
  assert.equal((await call('resume', { session, agents: [row, row] })).status, 400);
  server.holds.set(session, {});
  assert.equal((await call('resume', payload)).body.code, 'workflow-busy');
  server.holds.clear();
  const both = await Promise.all([call('resume', payload), call('resume', payload)]);
  assert.deepEqual(both.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(both.find(r => r.status === 200).body, { ok: true, resumed: [child], skipped: 0, mode: 'parent' });
  assert.equal(starts[0].sessionId, session);
  assert.equal(starts[0].workflowAccount, 'local');
  assert.equal(starts[0].codexProject.id, project.id);
  assert.match(starts[0].workflowContext['bridge.workflow'].value, /第 2 批续跑\n#65 原生/);
  assert.ok(!starts[0].message.includes(child));
  server.latest = { ...server.latest, status: 'completed' };
  assert.equal((await call('resume', payload)).body.code, 'workflow-changed', '不能依赖同秒末轮缓存');
  server.latest = { id: randomUUID(), status: 'interrupted' };
  assert.equal((await call('resume', payload)).body.code, 'workflow-changed');
  assert.equal(starts.length, 1);
});

test('父线程已载入但 turn/start 被拒绝，返回真实失败并解除续跑占位', async () => {
  const { server } = setup();
  const args = { session, agents: [{ id: child, turnId: server.latest.id, status: 'stopped' }] };
  _setRunnerForTest(async o => {
    o.onGen({ sessionId: session, events: [{ type: 'error', message: '无法开始此轮' }] });
    o.onSession(session);
    o.onTurnStarted('');
  });
  assert.deepEqual(await call('resume', args), { status: 409, body: { code: 'workflow-start', error: '无法开始此轮' } });
  _setRunnerForTest(async () => {}); // 核验后、开轮前另一台设备已占用父会话
  assert.equal((await call('resume', args)).body.code, 'workflow-busy');
});

test('代理密钥和内部请求不能以用户身份发起续跑，也不能覆盖主对话的审批与沙箱权限', async () => {
  const { server } = setup();
  const args = { session, agents: [{ id: child, turnId: server.latest.id, status: 'stopped' }], codexApproval: 'never', codexSandbox: 'danger-full-access' };
  const key = createAgentKey({ admin: true, gen: 'test' }, { label: 'workflow' }).token;
  assert.ok(key);
  setEffectiveToken(req => req.headers.token || '');
  let sent;
  _setRunnerForTest(async o => { sent = o; o.onGen({ sessionId: session, events: [] }); o.onSession(session); o.onTurnStarted(randomUUID()); });
  for (const credentials of [{ headers: { token: key } }, { [INTERNAL_IDENTITY]: admin }]) {
    assert.equal((await call('resume', args, admin, credentials)).status, 200);
    assert.equal(sent.codexApproval, undefined);
    assert.equal(sent.codexSandbox, undefined);
    assert.match(sent.message, /bridge 自动转来/);
  }
  assert.equal((await call('resume', args)).status, 200);
  assert.equal(sent.codexApproval, args.codexApproval);
  assert.equal(sent.codexSandbox, args.codexSandbox);
  assert.doesNotMatch(sent.message, /bridge 自动转来/);
});

test('同时运行超过两百个子任务，首个任务的实时输出被回收后仍可单独停止', async () => {
  const { server, all, interrupted } = setup();
  const expectedTurnId = server.start(child);
  for (let i = 0; i < 200; i++) {
    const id = randomUUID();
    all.set(id, { id, parentThreadId: session, status: { type: 'active' } });
    server.start(id);
  }
  assert.equal(server.agentLive.current(child), null);
  const { rowsIn } = await import('./index.mjs');
  const first = (await rowsIn(server, session)).find(a => a.id === child);
  assert.equal(first.turnId, expectedTurnId);
  assert.equal(first.canStop, true);
  server.agentRequests = { turnId: id => id === child ? expectedTurnId : '' };
  server.agentLive.lastTurns.clear();
  assert.equal((await call('stop', { session, agent: child, expectedTurnId })).status, 200);
  assert.deepEqual(interrupted, [{ threadId: child, turnId: expectedTurnId }]);
});

test('千项并发工作流按原序号保留各批次，只有选中且仍未完成的编号能进入续跑指令', () => {
  const rows = Array.from({ length: 1024 }, (_, i) => ({
    id: randomUUID(), turnId: randomUUID(), no: i + 1, status: i === 64 ? 'error' : i === 1023 ? 'stopped' : 'done',
    path: '不应传递的任务名', canResume: i === 64 || i === 1023,
  }));
  const chosen = selection(rows.toReversed());
  rows[1].status = 'error';
  rows[1].canResume = true;
  const { context, message, result } = checkpoint(chosen, rows, new Set([rows[64].id]));
  assert.deepEqual(result.resumed, [rows[64].id, rows[1023].id]);
  assert.equal(result.skipped, 1022);
  const text = context['bridge.workflow'].value;
  assert.match(text, /第 2 批续跑\n#65 模型中心/);
  assert.match(text, /第 16 批续跑\n#1024 原生/);
  assert.ok(!text.includes(rows[0].id) && !text.includes(rows[1].id));
  assert.ok(!text.includes(rows[0].path) && message.length < 100);
});

test('重载前检查后代任务，会遍历全部页，其他会话在跑不影响本会话，读取失败保守返回忙', async () => {
  const { server } = setup();
  const call = server.request.bind(server);
  server.request = (method, p) => p.cursor ? call(method, p) : { data: [], nextCursor: 'next' };
  server.start(sibling);
  assert.equal(await hasActiveChildren(server, session), false);
  server.start(nested);
  assert.equal(await hasActiveChildren(server, session), true);
  server.request = () => { throw new Error('timeout'); };
  assert.equal(await hasActiveChildren(server, session), true);
});

test('旧会话通过更新清单获得模型中心工具时可续跑，关闭策略后不可续跑', async (t) => {
  setup();
  const { provideModelService } = await import('@bridge/core/runtime/model-services.mjs');
  const { updatePolicy } = await import('@bridge/core/runtime/dispatch-policy.mjs');
  const { hubCatalog } = await import('../hub/provider.mjs');
  const { agentStarted, agentEnded } = await import('../ext-agents/ledger.mjs');
  const { updateThreadMeta } = await import('../codex-history.mjs');
  const { listAgents } = await import('./index.mjs');
  const service = provideModelService('control', 'T', {
    id: 'cx-test', name: 'cx-test', protocol: 'openai', baseUrl: 'http://127.0.0.1:9/v1',
    responsesUrl: 'http://127.0.0.1:9/v1', agents: ['codex'], members: true, models: [{ id: 'test-model', label: 'Test' }],
  });
  t.after(() => service.dispose());
  updatePolicy(ctx, { pool: 'hub' }, { scope: 'codex' });
  updateThreadMeta(session, ctx.codexHist, { tooling: 'hub1' });
  const root = path.join(process.env.CODEX_HOME, 'sessions'), id = randomUUID();
  mkdirSync(root, { recursive: true });
  const tool = { name: 'call', inputSchema: { properties: { op: {}, args: {} } } };
  const payload = { id: session, dynamic_tools: [{ type: 'namespace', name: 'bridge', tools: [tool] }] };
  writeFileSync(path.join(root, `rollout-2026-12-01T00-00-00-${session}.jsonl`), JSON.stringify({ type: 'session_meta', payload }) + '\n');
  agentStarted(id, { owner: ctx.key, parent: session, name: 'old', model: hubCatalog(ctx)[0].models[0].id });
  agentEnded(id, 'stopped');
  const old = async () => (await listAgents(ctx, { session })).agents.find(a => a.id === id);
  assert.equal((await old()).canResume, true);
  updatePolicy(ctx, { pool: 'all' }, { scope: 'codex' });
  assert.equal((await old()).canResume, false);
});

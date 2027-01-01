// 真 app-server + 仅回环的 Responses。临时目录、临时账号、白名单环境，断开本地测试进程也不影响工作区。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { startMockResponses, writeMockConfig, MOCK_ENV, mockText } from './testing/mock-responses.mjs';

test('临时 app-server 中断、HTTP 502、额度 429 的恢复都续原生历史且原文只出现一次', {
  skip: process.env.BRIDGE_CODEX_IT !== '1' && '设 BRIDGE_CODEX_IT=1 并安装 Codex 才跑', timeout: 90_000,
}, async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cx-recovery-it-'));
  const home = path.join(root, 'local'), cwd = path.join(root, 'work');
  process.env.BRIDGE_DATA_ROOT = root;
  process.env.VAULT_PATH = cwd;
  process.env.CODEX_HOME = home;
  mkdirSync(cwd);
  const mock = await startMockResponses();
  writeMockConfig(home, { baseUrl: mock.baseUrl });
  let sched, server;
  try {
    const { codexInstalled } = await import('./runtime/binary.mjs');
    if (!codexInstalled()) return t.skip('找不到 Codex 程序');
    const { getAppServer } = await import('./runtime/instances.mjs');
    server = getAppServer('local', { home, inherit: 'pool', env: MOCK_ENV });
    const { contextFor } = await import('@bridge/core/runtime/identity.mjs');
    const { runCodexChat } = await import('./agents/codex.mjs');
    const { createProject } = await import('./codex-projects.mjs');
    const { loadConversation, listConversations, lastTurn } = await import('./codex-history.mjs');
    const { startRecovery } = await import('./recovery.mjs');
    const { records } = await import('./recovery/state.mjs');
    const { isContinue } = await import('./agents/codex/continue-text.mjs');
    const ctx = { ...contextFor({ kind: 'admin' }), allowCodex: true };
    assert.equal(path.dirname(ctx.codexHist), root);
    const project = createProject(ctx.codexProjects, ctx, { path: cwd });
    const boot = () => startRecovery({ resolve: () => ctx, probe: async () => true });
    sched = boot();
    const users = body => body.input.filter(i => i.type === 'message' && i.role === 'user').map(i => i.content.map(c => c.text || '').join(''));
    const ledger = path.join(root, 'codex', 'recovery.json');

    for (const reason of ['restart', 'network', 'limit']) {
      const message = 'only-once-' + reason;
      let sid, snapshot;
      mock.setScript((body, _, req) => {
        if (!req.url.startsWith('/v1/responses') || !users(body).includes(message)) return;
        if (reason === 'network') return { status: 502, error: 'upstream disconnected' };
        if (reason === 'limit') return { status: 429, errorType: 'usage_limit_reached', error: 'usage limit reached' };
        // 记录进程退出前桥端的两份数据，模拟硬断电后收尾代码未能运行。
        const file = path.join(ctx.codexHist, sid + '.json');
        snapshot = { file, sidecar: readFileSync(file), ledger: readFileSync(ledger) };
        server.killSync();
        return { status: 502 };
      });
      await runCodexChat(null, null, { ctx, message, codexProject: project, attachments: [],
        codexApproval: 'untrusted', codexSandbox: 'read-only', onSession: id => { sid = id; } });
      assert.ok(sid);
      assert.equal(records.get(sid)?.reason, reason);
      sched.close();
      if (reason === 'restart') {
        assert.ok(snapshot);
        writeFileSync(snapshot.file, snapshot.sidecar);
        writeFileSync(ledger, snapshot.ledger);
      }
      await server.stop();
      sched = boot();
      const e = records.get(sid);
      assert.equal(e?.reason, reason);
      let after;
      mock.setScript((body, _, req) => {
        if (!req.url.startsWith('/v1/responses')) return;
        after = users(body);
        return { items: [mockText('mock recovered')] };
      });
      e.fireAt = 0;
      await sched.tick();
      assert.equal(records.size, 0);
      assert.equal(after?.filter(x => x === message).length, 1, reason);
      assert.ok(isContinue(after.at(-1)), reason);
      const history = loadConversation(sid, ctx.codexHist, { home: null, journal: true });
      assert.equal(history.messages.length, 2, reason);
      assert.equal(history.messages[0].text, message);
      assert.equal(history.messages[1].record.turnId, e.turnId);
      const latest = listConversations(ctx.codexHist, { inbox: true }).find(row => row.id === sid).latest;
      assert.ok(latest.nativeId && latest.nativeId !== e.nativeId, reason);
      assert.equal(lastTurn(sid, ctx.codexHist).nativeId, latest.nativeId);
      assert.equal(latest.turnId, e.turnId);
      assert.equal(history.messages[1].text, 'mock recovered');
    }
  } finally {
    sched?.close();
    server?.killSync();
    await mock.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 });
  }
});

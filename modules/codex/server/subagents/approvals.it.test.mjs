// 真 app-server + 本地假 Responses：父轮收工以后子线程才要求审批，用户仍能真正批准、拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pendingQuestions, sessionQuestions } from '@bridge/core/runtime/questions.mjs';
import { keepAwakeState } from '@bridge/core/runtime/keep-awake.mjs';
import { _setRegistryFileForTest } from '../pool/accounts.mjs';
import { busy } from '../pool/hosts.mjs';
import { claimThread } from '../ownership.mjs';
import { ensureConversation } from '../codex-history.mjs';
import { installAdopter, rememberOwner, forgetOwner } from '../agents/codex/adopt.mjs';
import { startHarness } from '../testing/app-server-harness.mjs';
import { mockFunctionCall, mockText } from '../testing/mock-responses.mjs';
import { agentPending } from './approvals.mjs';

const skip = process.env.BRIDGE_CODEX_IT !== '1' && '需要 BRIDGE_CODEX_IT=1 与本机 Codex';
const child = (name) => mockFunctionCall('spawn_agent', { task_name: name, message: '检查', fork_turns: 'none' }, undefined, { namespace: 'collaboration' });
async function until(check, what) {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail('没等到' + what);
}

test('原生子轮独跑，父会话仍能分开处理审批，批准后才执行', { skip, timeout: 60_000 }, async () => {
  const nth = new Map();
  const h = await startHarness({
    extraToml: '[features.multi_agent_v2]\nenabled = true\n',
    script(body) {
      const input = body.input || [];
      const who = (input.find((i) => i.type === 'agent_message')?.recipient || '/root').split('/').pop();
      if (who === 'root' && !JSON.stringify(input).includes('开始')) return { items: [mockText('预热')] };
      const n = (nth.get(who) || 0) + 1;
      nth.set(who, n);
      if (who === 'root') return { items: [n === 1 ? child('first') : n === 2 ? child('second') : mockText('父轮结束')] };
      if (n > 1) return { items: [mockText('子轮结束')] };
      const cmd = process.platform === 'win32' ? `Set-Content -LiteralPath ${who}.txt -Value ok` : `echo ok > ${who}.txt`;
      return { delayMs: 500, items: [mockFunctionCall('exec_command', { cmd })] };
    },
  });
  const c = h.client;
  const ctx = { kind: 'admin', key: c.id, cwd: h.workDir, codexHist: path.join(h.root, 'history') };
  const before = keepAwakeState().live;
  let session;
  try {
    _setRegistryFileForTest(path.join(h.root, 'pool', 'accounts.json'));
    installAdopter(c);
    const main = await c.runTurn({
      cwd: h.workDir, message: '开始', model: 'mock-model', sandbox: 'workspace-write', approvalPolicy: 'untrusted', timeoutMs: 20_000,
      onSession(id) {
        session = id;
        ensureConversation(id, ctx.codexHist, { titleHint: '测试', accountId: c.id });
        claimThread(ctx, id, c.id);
        rememberOwner(id, { ctx, cwd: h.workDir, accountId: c.id });
      },
    });
    assert.equal(main.status, 'completed', main.errorMsg);
    const cards = () => agentPending(ctx, { session }).pending;
    await until(() => cards().length === 2, '两张审批卡');
    assert.equal(c.turns.size, 0);
    assert.equal(busy(c), true);
    assert.equal(await c.stop(), false);
    assert.ok(keepAwakeState().live > before);
    assert.equal(sessionQuestions.list(session).length, 2);
    const a = cards().find((ev) => ev.codex.agentPath === '/root/first');
    const b = cards().find((ev) => ev.codex.agentPath === '/root/second');
    assert.ok(a && b && a.qid !== b.qid && a.codex.threadId !== b.codex.threadId);
    assert.equal(existsSync(path.join(h.workDir, 'first.txt')), false);
    pendingQuestions.get(b.qid).settle({ decision: 'deny' });
    await until(() => cards().length === 1, '保留另一张卡');
    assert.equal(cards()[0].qid, a.qid);
    pendingQuestions.get(a.qid).settle({ decision: 'once' });
    await until(() => !busy(c), '子轮结束');
    assert.equal(existsSync(path.join(h.workDir, 'first.txt')), true);
    assert.equal(existsSync(path.join(h.workDir, 'second.txt')), false);
    assert.equal(sessionQuestions.has(session), false);
    assert.equal(keepAwakeState().live, before);
    assert.equal(c.threadRequestHandlers.size, 0);
  } finally {
    if (session) forgetOwner(session);
    await h.cleanup();
  }
});

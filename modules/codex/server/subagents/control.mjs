import { findGenBySession } from '@bridge/core/runtime/gen.mjs';
import { codexGenKey } from '../agents/codex/gen.mjs';
import { threadOf } from '../threads/ops.mjs';
import { ownsThread } from '../ownership.mjs';
import { extAgentsOf, stopExternal } from '../ext-agents/ledger.mjs';
import { runHeadless, RELAY_NOTE } from '../tools/deliver.mjs';
import { admitUnattended } from '../recovery/admit.mjs';
import { listAgents, runningChildTurn, serverOfAgent } from './index.mjs';
import { checkpoint, selection } from './checkpoint.mjs';
import { currentAgentContext } from './access.mjs';

const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const changed = () => err(409, '子智能体的当前轮次已更改，请刷新后重试', 'agent-changed');
const busy = () => err(409, '主对话正在运行，请等待本轮结束', 'workflow-busy');
const starting = new Set();

export async function stopAgent(ctx, { session, agent, expectedTurnId } = {}) {
  const { id, server, external } = await serverOfAgent(ctx, { session, agent });
  const turnId = expectedTurnId;
  if (!ownsThread(ctx, session) || !currentAgentContext(server, ctx)) throw err(404, '会话不存在');
  if (!turnId || typeof turnId !== 'string') throw changed();
  if (external) {
    if (server.activeTurnId(id) !== turnId || !stopExternal(ctx, session, id, turnId)) throw changed();
  } else {
    // 原生子线程从不占父会话的 bridge 轮。远端再检查一次 turnId，防止核验间隙同一线程已被复用。
    if (runningChildTurn(server, id) !== turnId) throw changed();
    try { await server.request('turn/interrupt', { threadId: id, turnId }, 10_000); }
    catch (e) {
      if (!server.runningThreads.has(id) || /active turn|no .*turn|not running/i.test(e.message)) throw changed();
      throw e;
    }
  }
  return { ok: true, agent: id, turnId };
}

function idle(ctx, { server, sessionId }) {
  const gen = findGenBySession(codexGenKey(ctx.key), sessionId);
  if ((gen && !gen.done) || server.turns.has(sessionId) || server.runningThreads.has(sessionId) || server.holds?.has(sessionId)) throw busy();
}

// onSession 只表示线程已载入，turn/start 仍可能失败。收到原生轮次编号才报告已启动。
function launch(ctx, thread, plan, options, human) {
  const { sessionId, meta } = thread;
  const admission = admitUnattended(ctx, sessionId, meta.model);
  return new Promise((resolve, reject) => {
    let gen, started = false;
    runHeadless({
      ...admission, ctx, sessionId, attachments: [], attachmentMeta: [],
      message: human ? plan.message : `${RELAY_NOTE}\n\n${plan.message}`,
      workflowContext: plan.context, workflowAccount: plan.native ? thread.accountId : undefined,
      codexMode: options.codexMode === 'plan' ? 'plan' : undefined,
      ...(human ? { codexApproval: options.codexApproval || meta.approvalPolicy, codexSandbox: options.codexSandbox || meta.sandbox } : {}),
      onGen: g => { gen = g; },
      onSession: id => {
        if (id !== sessionId) { gen?.abort.abort(); reject(err(409, '工作流所属会话已更改', 'workflow-changed')); }
      },
      onTurnStarted: turnId => {
        if (!turnId || gen?.sessionId !== sessionId || gen.abort?.signal.aborted) return;
        started = true;
        resolve(plan.result);
      },
    }).then(() => {
      if (started) return;
      if (!gen) return reject(busy());
      const error = gen.events.findLast(e => e.type === 'error');
      reject(err(409, error?.message || '工作流续跑失败', 'workflow-start'));
    }, reject);
  });
}

export async function resumeAgents(ctx, input = {}, { human = false } = {}) {
  const { session } = input;
  const thread = threadOf(ctx, session);
  idle(ctx, thread);
  if (starting.has(thread.sessionId)) throw busy();
  starting.add(thread.sessionId);
  try {
    const selected = selection(input.agents);
    // 反查当前账号、旧账号及模型中心的归属。待续跑的轮不复用名册的秒级缓存。
    const { agents } = await listAgents(ctx, { session }, selected.targets);
    const plan = checkpoint(selected, agents, new Set(extAgentsOf(ctx, session).map(a => a.id)));
    const current = currentAgentContext(thread.server, ctx);
    if (!current) throw err(403, '当前账号无权继续此工作流');
    const now = threadOf(current, session);
    if (thread.server !== now.server) throw err(409, '工作流所属会话已更改', 'workflow-changed');
    idle(current, now);
    return await launch(current, now, plan, input, human);
  } finally {
    starting.delete(thread.sessionId);
  }
}

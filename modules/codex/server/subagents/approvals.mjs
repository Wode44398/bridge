// 父轮先于子轮结束时，卡仍属于原会话。只保留未答的原始卡面，不挂在会被清理或复用的 gen 上。
import { onlyUserMayAnswer, pendingQuestions } from '@bridge/core/runtime/questions.mjs';
import { assistantCaller } from '@bridge/core/runtime/user-only.mjs';
import { findGenBySession } from '@bridge/core/runtime/gen.mjs';
import { codexGenKey } from '../agents/codex/gen.mjs';
import { approvalHandler } from '../approvals/index.mjs';
import { localQid } from '../approvals/cards.mjs';
import { ownsThread } from '../ownership.mjs';
import { setAgentsPending } from '../recovery/state.mjs';

const sessions = new Map();   // 父会话 -> Map(qid -> { key, ev, abort })

export function pendingForAgents(ctx, sessionId) {
  const pending = [];
  for (const { key, ev } of sessions.get(sessionId)?.values() || []) {
    if (key === ctx?.key && pendingQuestions.get(ev.qid)?.ownerKey === key) pending.push(ev);
  }
  return pending;
}

/** 不查进程：切过号的会话可能有几百条历史记录，等待名册会让答卡也被拖住。 */
export function agentPending(ctx, { session } = {}, req) {
  if (!ownsThread(ctx, session)) throw Object.assign(new Error('会话不存在'), { status: 404 });
  const pending = pendingForAgents(ctx, session);
  if (!assistantCaller(req)) return { pending };
  return { pending: pending.filter((ev) => !ev.userOnly && !onlyUserMayAnswer(ev.qid, pendingQuestions.get(ev.qid))) };
}

export function cancelAgentCards({ sessionId, key }) {
  const lists = sessionId ? [sessions.get(sessionId)] : sessions.values();
  for (const list of lists) for (const card of list?.values() || []) {
    if (!key || card.key === key) card.abort.abort();
  }
}

/** 与主轮共用围栏、卡片、回执和身份校验，仅把取消信号与发卡位置绑定到子请求。 */
export async function askForAgent(req, { ctx, cwd, sessionId, agentPath, abort, interrupt, change }) {
  const { threadId } = req.params;
  const qid = localQid(threadId);
  const parent = findGenBySession(codexGenKey(ctx.key), sessionId);
  const gen = { sessionId, cwd, unattended: !parent || parent.done || parent.unattended };
  const send = (ev) => {
    if (ev.type !== 'perm_request' && ev.type !== 'question') return;
    let cards = sessions.get(sessionId);
    if (!cards) sessions.set(sessionId, (cards = new Map()));
    cards.set(qid, { key: ctx.key, ev: { ...ev, codex: { ...ev.codex, threadId, agentPath } }, abort });
    if (cards.size === 1) setAgentsPending(ctx, sessionId, true);
  };
  const approve = approvalHandler(ctx, {
    getGen: () => gen, requestQid: qid, signal: abort.signal, unattendedAfter: parent?.settled, interrupt, send,
  });
  if (change) approve.onNotification('item/started', { item: change });
  try {
    // resolved 用 RPC 原号在本连接内撤销，不走主轮按全局 qid 查卡的订阅。
    return await approve(req);
  } finally {
    const cards = sessions.get(sessionId);
    if (cards?.delete(qid) && !cards.size) {
      sessions.delete(sessionId);
      setAgentsPending(ctx, sessionId, false);
    }
  }
}

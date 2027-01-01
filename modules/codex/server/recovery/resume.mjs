// 台账只留服务端签发的身份键，不留浏览器令牌、客户端来源或旧 ctx 的能力。代发与本人必须走原来的通道。
import { FEATURES } from '@bridge/core/config/index.mjs';
import { contextFor, identityFromReplayTag } from '@bridge/core/runtime/identity.mjs';
import { laneKey } from '@bridge/core/runtime/principal.mjs';
import { familyAgentTurnEnded } from '@bridge/core/runtime/session-family.mjs';
import { groupPaused } from '@bridge/core/runtime/session-family/group-hooks.mjs';
import { pendingFor } from '@bridge/core/runtime/questions.mjs';
import { effectiveSettings } from '../settings.mjs';
import { projectOf } from '../agents/codex/chat-entry.mjs';
import { canContinueTurn } from '../codex-history.mjs';
import { threadAccount, threadKnown, ownsThread } from '../ownership.mjs';
import { useThreadServer } from '../pool/index.mjs';
import { migrating } from '../pool/migrate.mjs';
import { admitUnattended, checkUnattended } from './admit.mjs';
import { agentsPending, claim, current, drop, flush, isEnabled } from './state.mjs';
import { restoreCooldowns } from './windows.mjs';

export function resolveRecovery(e) {
  const who = identityFromReplayTag(e.lane);
  if (!who || (who.kind === 'user' && !FEATURES.multiUser && !who.service)) return null;
  const ctx = contextFor(who);
  return ctx.allowCodex && ctx.key === e.key && laneKey(ctx) === e.lane ? ctx : null;
}

function allowed(ctx, e) {
  if (!ctx || !current(e)) return false;
  if (e.defaults) {
    const now = effectiveSettings(ctx);
    if (Object.entries(e.defaults).some(([k, v]) => now[k] !== v)) return false;
  }
  return isEnabled(ctx, e.reason) && !agentsPending(ctx, e.sessionId) && !pendingFor(e.sessionId, e.key)
    && groupPaused(ctx, 'codex', e.sessionId) !== 'member'
    && threadKnown(e.sessionId) && ownsThread(ctx, e.sessionId) && !migrating(e.sessionId)
    && canContinueTurn(e.sessionId, ctx.codexHist, e.turnId, false, e.relay);
}

const projectMatches = (p, e) => !!p && p.id === e.projectId && p.path === e.cwd;
const busy = (server, sid) => server.turns?.has(sid) || server.runningThreads?.has(sid) || server.holds?.has(sid);

export async function interruptedTail(server, e) {
  const threadId = e.sessionId;
  if (busy(server, threadId)) return false;
  const q = await server.request('thread/queue/list', { threadId, limit: 1 }, 15_000);
  if (!Array.isArray(q?.data) || q.data.length || busy(server, threadId)) return false;
  // 只要最后一个物理轮次的编号和终态。full 会把整轮内嵌的图片、工具结果也读进内存。
  const last = await server.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }, 15_000);
  const t = last?.data?.[0];
  if (!t || t.id !== e.nativeId || busy(server, threadId)) return false;
  // 进程猝死后，Codex 把没写完的轮读作 interrupted，主动打断的则有结束时间。
  return e.reason === 'restart' ? t.status === 'interrupted' && t.completedAt == null : t.status === 'failed';
}

const familyOf = e => ({ origin: { kind: 'auto', from: e.family?.from || [] }, calls: e.family?.calls || [] });

export function releaseReport(e, resolve = resolveRecovery) {
  if (!e.family) return;
  const ctx = resolve(e);
  if (ctx && ownsThread(ctx, e.sessionId)) familyAgentTurnEnded(ctx, 'codex', {
    sessionId: e.sessionId, family: familyOf(e), userTouched: !!e.family.user,
  }, { status: 'failed', text: '自动继续已取消，任务未完成。' });
}

export async function resume(e, { resolve, run, probe }) {
  const ctx = resolve(e), sid = e.sessionId;
  if (!allowed(ctx, e)) return drop(e);
  const { codexProject } = checkUnattended(ctx, sid, e.options.codexModel);
  if (!projectMatches(codexProject, e)) return drop(e);
  const accountId = threadAccount(sid);
  const { server, seat } = useThreadServer(ctx, { accountId });
  if (e.reason === 'network' && !await probe(accountId, seat)) return 'offline';
  if (!current(e) || !await interruptedTail(server, e)) return drop(e);
  // 进程启动、读原生历史和探测都可能很慢，等待期间用户可能已发话、撤销、改权限或迁移。
  const fresh = resolve(e);
  if (!allowed(fresh, e) || threadAccount(sid) !== accountId) return drop(e);
  if (e.fireAt > Date.now()) return;
  if (e.reason === 'limit') restoreCooldowns(fresh, e);
  if (!canContinueTurn(sid, fresh.codexHist, e.turnId, true, e.relay)) return drop(e);
  const admitted = admitUnattended(fresh, sid, e.options.codexModel);
  if (!projectMatches(admitted.codexProject, e)) return drop(e);
  e.attempts = { ...e.attempts, [e.reason]: e.attempt };
  if (!flush()) return drop(e);
  const canRecover = () => {
    const now = resolve(e);
    return allowed(now, e) && now.tier === fresh.tier && projectMatches(projectOf(now, sid).project, e);
  };
  await run(null, null, {
    ...admitted, ...e.options, ctx: fresh, sessionId: sid, continues: e.turnId, message: '', attachments: [], attachmentMeta: [],
    recovery: e, family: familyOf(e),
    canRecover,
    recheck: async (s, id) => canRecover() && await interruptedTail(s, e) && canRecover() && threadAccount(sid) === id,
    onGen: gen => {
      if (e.family?.user) gen.userTouched = true;
      claim(e, gen);
    },
  });
  // 占不到 gen 或选号时用户已取消：没有向 Codex 发送任何内容。
  if (current(e)) drop(e);
}

// 撞线换号：一轮因额度失败时，原号进冷却；选号与无缝换号都开着就把会话迁到下一个号，由编排重跑这一轮。

import { setThreadAccount } from '../../ownership.mjs';
import * as pool from '../../pool/index.mjs';
import { isLimitError, markLimited, cooling } from '../../pool/limits.mjs';
import { nextAccount } from '../../pool/router.mjs';
import { migrateThread } from '../../pool/migrate.mjs';

export function limitHit(r) {
  return !!(r && r.isError && r.status !== 'interrupted' && isLimitError(r.errorMsg, r.errorInfo));
}

/**
 * @returns {Promise<{ route:object|null, limit:object }>}
 *   route：接手的号（已迁好会话、改好 sidecar）；null = 不换（选号关、无缝换号关、没有可用的号、迁移失败）
 *   limit：撞线信息 { accountId, until, switched, reason? }，进错误事件给前端（「换号继续」要用）
 */
export async function switchAfterLimit(ctx, { route, threadId, histDir, model }) {
  // 模型中心的会话不换号：它的额度是上游服务的，换到 ChatGPT 号上提供方也对不上
  if (route.accountId === 'hub') return { route: null, limit: { accountId: 'hub', until: null, switched: false, reason: 'hub' } };
  markLimited(route.accountId);
  const limit = { accountId: route.accountId, until: cooling(route.accountId)?.until || null, switched: false };
  const toId = nextAccount(ctx, route.accountId, { model });
  if (!toId) return { route: null, limit: { ...limit, reason: 'no-switch' } };
  try {
    if (threadId) {
      await migrateThread({ threadId, fromId: route.accountId, toId, onCopied: () => setThreadAccount(ctx, threadId, toId) });
    }
    const next = await pool.serverForTurn(ctx, { accountId: toId, sessionId: threadId || null, model });
    return { route: next, limit: { ...limit, switched: true, to: toId } };
  } catch (e) {
    return { route: null, limit: { ...limit, reason: 'migrate-failed', error: String(e?.message || e).slice(0, 300) } };
  }
}

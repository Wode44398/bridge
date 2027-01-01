import { codexCtxOf, readJsonBody, replyJson } from '../routes/common.mjs';
import { ownsThread } from '../ownership.mjs';
import { cancelRecovery, recoverySaved, SAVE_ERROR } from './state.mjs';

export function registerRecoveryRoutes(router, { identify }) {
  const codexCtx = codexCtxOf(identify);
  router.on('POST', '/api/codex/recovery/cancel', async (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const body = await readJsonBody(req, res); if (!body) return;
    const { sessionId, turnId, waitId } = body;
    if (![sessionId, turnId, waitId].every(s => typeof s === 'string' && s.trim())) return replyJson(res, 400, { error: '缺少会话、轮次或等待编号' });
    if (!ownsThread(ctx, sessionId)) return replyJson(res, 404, { error: '会话不存在' });
    // 客户端可能看到几分钟前的状态，仅撤销相应轮次的等待，绝不打断已开始的任务。
    const cancelled = cancelRecovery(ctx, sessionId, turnId, waitId);
    if (!recoverySaved()) return replyJson(res, 503, { ok: false, error: SAVE_ERROR });
    return replyJson(res, 200, { ok: true, cancelled });
  });
}

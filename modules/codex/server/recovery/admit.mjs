// 无连接的自动轮也要走项目授权、并发与成员额度检查。身份由调用方重新解析，不能用上一次请求留下的 ctx。
import { getLiveGens } from '@bridge/core/runtime/gen.mjs';
import { pendingFor } from '@bridge/core/runtime/questions.mjs';
import { groupPaused } from '@bridge/core/runtime/session-family/group-hooks.mjs';
import { billingUser, quotaBlock } from '@bridge/core/runtime/quota.mjs';
import { noteTurnStart } from '@bridge/core/users.mjs';
import { projectOf } from '../agents/codex/chat-entry.mjs';
import { runLimits, codexGenKey } from '../agents/codex/gen.mjs';
import { reservedRuns } from '../agents/codex/adopt.mjs';
import { paysSelfAt } from '../member/place.mjs';
import { ownsThread } from '../ownership.mjs';
import { poolSettings } from '../pool/accounts.mjs';

const refuse = (status, code, message) => { throw Object.assign(new Error(message), { status, code }); };

export function checkUnattended(ctx, sessionId, model) {
  if (!ctx?.allowCodex) refuse(403, 'forbidden', '此账号无权使用 Codex');
  if (!ownsThread(ctx, sessionId)) refuse(404, 'not-found', '会话不存在');
  if (groupPaused(ctx, 'codex', sessionId) === 'member') refuse(409, 'paused', '工作组已暂停');
  const live = getLiveGens(codexGenKey(ctx.key));
  if (live.some(g => g.sessionId === sessionId)) refuse(409, 'busy', '此会话已有任务正在执行');
  if (pendingFor(sessionId, ctx.key)) refuse(409, 'pending', '此会话有待处理的请求');
  const p = projectOf(ctx, sessionId);
  if (p.error) refuse(p.status || 409, 'project', p.error);
  const max = runLimits(ctx, poolSettings()).maxPerKey;
  if (max && live.length + reservedRuns(ctx.key) >= max) refuse(409, 'per-key', '同时进行的 Codex 任务已达上限');
  const billTo = paysSelfAt(ctx, sessionId, model) ? null : billingUser(ctx);
  const block = billTo && quotaBlock(billTo);
  if (block) refuse(429, 'quota', block.message || block.title || '额度已用尽');
  return { codexProject: p.project, billTo };
}

export function admitUnattended(ctx, sessionId, model) {
  const { codexProject } = checkUnattended(ctx, sessionId, model);
  // 选号与迁移可能失败，也可能被用户取消。拿到 gen 再过一次额度闸，进入成员沙箱的由 lane.take 按实际座位记账。
  const unattendedAdmission = () => {
    const who = paysSelfAt(ctx, sessionId, model) ? null : billingUser(ctx);
    if (!who) return null;
    const over = quotaBlock(who);
    if (!over) noteTurnStart(who);
    return over;
  };
  return { codexProject, unattendedAdmission };
}

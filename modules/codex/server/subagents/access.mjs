// 会话可能换过号。权限要按仍在执行子任务的那个进程核对，不能跟着父会话的新号走。
import { contextFor, identityOfCtx } from '@bridge/core/runtime/identity.mjs';
import { boxed } from '@bridge/core/runtime/member-box.mjs';
import { HUB_ID, hubServices } from '../hub/provider.mjs';
import { reachWhy } from '../member/place.mjs';
import { getAccount } from '../pool/accounts.mjs';
import { lendBlock } from '../pool/lend.mjs';

export function currentAgentContext(server, ctx) {
  if (ctx?.kind === 'admin') return ctx;
  const identity = identityOfCtx(ctx);
  if (!identity) return null;
  const now = contextFor(identity);
  const seat = server.seat;
  if (!now.allowCodex || now.key !== ctx.key || (boxed(now) || '') !== (seat?.member || '')) return null;
  const accountId = seat?.accountId || server.id;
  if (accountId === HUB_ID) return hubServices(now).length ? now : null;
  // 冻结只影响下一轮选号，不撤回本轮授权。
  if (seat?.own) return ['', 'frozen'].includes(reachWhy(now, seat)) ? now : null;
  const account = getAccount(accountId);
  return account && !account.disabled && !account.pending && !lendBlock(now, account) ? now : null;
}

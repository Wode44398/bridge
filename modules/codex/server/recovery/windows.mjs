// 只有允许无缝切换且依然可借用的账号才能提前唤醒会话。成员沙箱的两边有独立的付费选择，交由 placeTurn 处理。
import { boxed } from '@bridge/core/runtime/member-box.mjs';
import { accountIsFrozen, getAccount, routerSettings } from '../pool/accounts.mjs';
import { cachedLimits, cooling, markLimited } from '../pool/limits.mjs';
import { loggedIn, reachable } from '../pool/router.mjs';

function allowed(ctx, id) {
  const r = routerSettings();
  if (id === 'hub' || boxed(ctx) || !r.enabled || !r.seamless) return [id];
  return [id, ...reachable(ctx).filter(a => a.id !== id && loggedIn(a) && !accountIsFrozen(a)).map(a => a.id)];
}

function resetOf(id) {
  const hold = cooling(id);
  if (!hold || hold.reason === 'auth') return 0;
  // 五小时与周额度若都用尽，两个窗口都恢复后这个号才可用。
  const resets = (cachedLimits(id)?.buckets || []).flatMap(b => b.windows)
    .filter(w => w.usedPercent >= 100 && w.resetsAt).map(w => w.resetsAt * 1000);
  return Math.max(hold.until, ...resets);
}

export function limitTime(ctx, e, limit) {
  e.windows = {};
  for (const id of allowed(ctx, e.accountId)) {
    const at = resetOf(id) || (id === e.accountId ? Number(limit?.until) : 0);
    if (at > Date.now()) e.windows[id] = at;
  }
  const times = Object.values(e.windows);
  return times.length ? Math.min(...times) : 0;
}

export function limitChanged(ctx, e, id) {
  if (id !== e.accountId && !Object.hasOwn(e.windows || {}, id)) return 0;
  const eligible = allowed(ctx, e.accountId);
  if (!eligible.includes(id) || cooling(id)?.reason === 'auth') return 0;
  // 重置卡成功与健康轮次都会清掉冷却。保留尚未重新读到的其他号的时间，尤其在重启后。
  const at = resetOf(id);
  e.windows[id] = at || Date.now();
  return Math.min(...eligible.map(k => e.windows[k]).filter(Boolean));
}

// 冷却原本只在内存里。跨重启时不能让刚准备好的备用号被仍在冷却的原号挡住。
export function restoreCooldowns(ctx, e) {
  for (const id of allowed(ctx, e.accountId)) {
    const until = e.windows?.[id];
    if (until > Date.now() && !cooling(id) && !cachedLimits(id) && getAccount(id)) markLimited(id, { until });
  }
}

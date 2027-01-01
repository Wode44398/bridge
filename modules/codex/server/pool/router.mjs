// 选号：新会话用哪个号（已有会话固定在它的号上，撞线换号见 migrate.mjs）。语义照 agy / Claude 号池：
//   选号关（默认）：一律用当前号（= 单号行为）；成员用不了当前号时取第一个共享号。
//   primary：按顺序第一个可用的；fill：当前号用到撞线，再往下顺延并把它设为当前号；smart：剩余额度最多的（同分按顺序）。
// 可用 = 没停用、没冻结、登录完成、不在冷却（同一个 ChatGPT 账号的另一份登录额度用尽也算）、身份够得着（成员只能用共享号，见 lend.mjs）、模型在这个号的目录里（目录已知时）。
// 冻结的号连「选号关着就用当前号」那条也不走（当前号恒不冻结，见 accounts.mjs）；它够得着（reachable），只是不选。

import { listAccounts, activeAccountId, routerSettings, setActive, accountIsFrozen, sameLogin } from './accounts.mjs';
import { homeOf, hasAuthFile } from './homes.mjs';
import { cooling, headroom } from './limits.mjs';
import { lendBlock } from './lend.mjs';
import { boxed } from '@bridge/core/runtime/member-box.mjs';

let supportsModel = () => null;
/** 目录未知返回 null：允许尝试，但不足以认定必须换号或应该迁入。 */
export function setModelSupport(fn) { if (typeof fn === 'function') supportsModel = fn; }

export const memberOf = (ctx) => ctx?.kind !== 'admin';

export function loggedIn(a) {
  if (!a || a.pending) return false;
  return hasAuthFile(homeOf(a));
}

/** 这个身份够得着的号（不看冷却与模型）。 */
export function reachable(ctx, accounts = listAccounts()) {
  return accounts.filter((a) => !a.disabled && !a.pending && !lendBlock(ctx, a));
}

/** 此刻用不了：它自己在冷却，或同一个 ChatGPT 账号的另一份登录额度用尽了（额度是同一份；登录失效各算各的）。 */
export function spent(a) {
  if (cooling(a.id)) return true;
  return listAccounts().some((b) => { const c = b.id !== a.id && sameLogin(a, b) && cooling(b.id); return !!c && c.reason !== 'auth'; });
}

/** 这个身份此刻能开新会话的号，按注册表顺序。 */
export function eligible(ctx, { model = null, exclude = [] } = {}) {
  const skip = new Set(exclude);
  return reachable(ctx).filter((a) => !skip.has(a.id) && !accountIsFrozen(a) && loggedIn(a) && !spent(a) && (!model || supportsModel(a.id, model) !== false));
}

// 沙箱成员有自己的账号选择和计费边界，不能因速度跨到另一侧。
export function smartRouting(ctx, r = routerSettings()) {
  return r.enabled && r.strategy === 'smart' && !boxed(ctx);
}

/** 只有原号明确缺少所选型号或速度、且目标号明确支持时才迁移。 */
export function smartTarget(ctx, fromId, model, speed) {
  if (!model || !smartRouting(ctx) || supportsModel(fromId, model, speed) !== false) return null;
  const { accountId } = pickAccount(ctx, { model, speed });
  return accountId && supportsModel(accountId, model, speed) === true ? accountId : null;
}

function score(a, order) {
  const h = headroom(a.id);
  const remaining = h.remaining == null ? 50 : h.remaining;
  // 快重置的号多用一点：一小时内重置的加分，越近越多
  const soon = h.resetsAt ? Math.max(0, 1 - (h.resetsAt - Date.now()) / 3600_000) * 10 : 0;
  return remaining + soon - order * 0.01;
}

/**
 * @returns {{ accountId:string|null, reason:string }}
 *   reason：none-shared（成员没有共享号）/ none-available（都不可用）/ active / primary / fill / smart
 */
export function pickAccount(ctx, { model = null, speed = null, exclude = [], peek = false } = {}) {
  const r = routerSettings();
  // 按模型筛：哪个号都没有这个模型（没选模型时用的静态默认，免费号目录里常没有）就不按模型筛——
  // 后面会按选中号的目录把模型夹成它的默认模型，比回「没有可用的号」强
  let list = eligible(ctx, { model, exclude });
  // 先满足所选档位，再按额度打分。支持该档的号全都撞线时，仍可按原规则降档续跑。
  if (model && smartRouting(ctx, r)) {
    const fit = list.filter(a => supportsModel(a.id, model, speed) === true);
    if (fit.length) list = fit;
  }
  if (!list.length && model) list = eligible(ctx, { exclude });
  const active = activeAccountId();
  if (!reachable(ctx).length) return { accountId: null, reason: memberOf(ctx) ? 'none-shared' : 'none-available' };
  if (!r.enabled) {
    // 管理员：当前号只要没停用就用它（撞线也照用，报错由这一轮自己给出 = 单号行为）
    if (!memberOf(ctx) && !exclude.includes(active) && reachable(ctx).some((a) => a.id === active && !accountIsFrozen(a))) return { accountId: active, reason: 'active' };
    const own = list.find((a) => a.id === active) || list[0];
    return own ? { accountId: own.id, reason: 'active' } : { accountId: null, reason: 'none-available' };
  }
  if (!list.length) return { accountId: null, reason: 'none-available' };
  if (r.strategy === 'primary') return { accountId: list[0].id, reason: 'primary' };
  if (r.strategy === 'fill') {
    const cur = list.find((a) => a.id === active);
    if (cur) return { accountId: cur.id, reason: 'fill' };
    if (!peek && !memberOf(ctx)) setActive(list[0].id);
    return { accountId: list[0].id, reason: 'fill' };
  }
  let best = list[0];
  let bestScore = -Infinity;
  list.forEach((a, i) => { const s = score(a, i); if (s > bestScore) { best = a; bestScore = s; } });
  return { accountId: best.id, reason: 'smart' };
}

/** 撞线后接手的号（seamless 换号用）：同一身份可用、排除撞线的那个。选号关着时不换。 */
export function nextAccount(ctx, fromId, { model = null, speed = null } = {}) {
  const r = routerSettings();
  if (!r.enabled || !r.seamless) return null;
  const pick = pickAccount(ctx, { model, speed, exclude: [fromId] });
  return pick.accountId && pick.accountId !== fromId ? pick.accountId : null;
}

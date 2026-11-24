// Codex 的有效设置：按身份的审批 / 沙箱默认档（管理员可改，值夹到那一档允许的范围）、成员并发、目标开关。
// 设置存在号池注册表的 settings 里（pool/accounts.mjs）。

import * as accounts from './pool/accounts.mjs';
import { policyDefaults } from './approvals/index.mjs';

// 按身份的默认档：管理员可改两档（admin / member），值必须在那一档允许的范围里
export function cleanApproval(patch = {}) {
  const out = {};
  for (const who of ['admin', 'member']) {
    const p = patch[who];
    if (!p || typeof p !== 'object') continue;
    const allowed = policyDefaults(who === 'admin' ? { kind: 'admin' } : { kind: 'user' });
    const v = {};
    if (allowed.approvals.includes(p.approvalPolicy)) v.approvalPolicy = p.approvalPolicy;
    if (allowed.sandboxes.includes(p.sandbox)) v.sandbox = p.sandbox;
    if (Object.keys(v).length) out[who] = v;
  }
  return out;
}

export function effectiveSettings(ctx) {
  const s = accounts.poolSettings();
  const who = ctx?.kind === 'admin' ? 'admin' : 'member';
  const d = policyDefaults(ctx);
  const mine = s.approval?.[who] || {};
  return {
    approvalPolicy: d.approvals.includes(mine.approvalPolicy) ? mine.approvalPolicy : d.approvalPolicy,
    sandbox: d.sandboxes.includes(mine.sandbox) ? mine.sandbox : d.sandbox,
    approvals: d.approvals,
    sandboxes: d.sandboxes,
    maxRuns: ctx?.kind === 'admin' ? null : s.memberMaxRuns,
    goalsEnabled: ctx?.kind === 'admin' && s.goalsEnabled === true,
  };
}


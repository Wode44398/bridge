// Codex 设置（方案第十一节）：管理员读写；成员只读自己的有效值（能选哪些审批 / 沙箱档、同时能跑几轮）。

import * as accounts from '../pool/accounts.mjs';
import { policyDefaults, APPROVAL_POLICIES, SANDBOXES } from '../approvals/index.mjs';
import { effectiveSettings, cleanApproval } from '../settings.mjs';
import { codexCtxOf, adminCtxOf, readJsonBody, replyJson } from './common.mjs';

export function registerCodexSettingsRoutes(router, { identify }) {
  const codexCtx = codexCtxOf(identify);
  const adminCtx = adminCtxOf(identify);

  router.on('GET', '/api/codex/settings', (req, res) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const mine = effectiveSettings(ctx);
    if (ctx.kind !== 'admin') { replyJson(res, 200, { effective: mine }); return; }
    replyJson(res, 200, {
      effective: mine,
      settings: accounts.poolSettings(),
      choices: { approvals: APPROVAL_POLICIES, sandboxes: SANDBOXES, member: policyDefaults({ kind: 'user' }) },
      platform: process.platform,
    });
  });

  router.on('POST', '/api/codex/settings', async (req, res) => {
    const ctx = adminCtx(req, res); if (!ctx) return;
    const body = await readJsonBody(req, res); if (!body) return;
    const patch = { ...body };
    if (body.approval) patch.approval = cleanApproval(body.approval);
    delete patch.features;   // 特性开关由审批桥按线程下发，不在这里改
    replyJson(res, 200, { ok: true, settings: accounts.setPoolSettings(patch), effective: effectiveSettings(ctx) });
  });
}

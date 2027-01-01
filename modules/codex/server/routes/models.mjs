// GET /api/codex/models：{ accounts:{ <号>: [模型…] }, merged:[…], hub:[…] }
//   accounts：这个身份够得着的每个号的目录（号的进程没在跑、还没拉过目录的为 null）
//   merged：各号目录去重合并（新会话的模型菜单用；选了某个模型，选号只在支持它的号里挑）
//   hub：模型中心给 Codex 的服务与模型（模型 id 是「<服务>/<模型>」，原样当 codexModel 发）

import { listAccounts } from '../pool/accounts.mjs';
import { eligible, pickAccount, reachable, smartRouting } from '../pool/router.mjs';
import { wakeSpeedCatalogs } from '../pool/wake.mjs';
import { cachedModels, combinedTiers, modelsFor } from '../models/catalog.mjs';
import { hubCatalog } from '../hub/provider.mjs';
import { boxed } from '@bridge/core/runtime/member-box.mjs';
import { seatChoices } from '../member/view.mjs';
import { seatOf } from '../member/seats.mjs';
import { pickCodex } from '../member/pick.mjs';
import { codexCtxOf, replyJson } from './common.mjs';

// 智能分派先选速度再选号。其余模式按实际选号策略预览，打开菜单不能触发「用满再换」。
export function menuModels(ctx, ids, accounts) {
  const seen = new Map(), box = boxed(ctx);
  const smartIds = smartRouting(ctx) ? eligible(ctx).map(a => a.id) : null;
  for (const id of ids) for (const m of (accounts[id] || [])) {
    const cur = seen.get(m.model);
    if (cur) cur.accounts.push(id);
    else seen.set(m.model, { ...m, accounts: [id] });
  }
  for (const row of seen.values()) {
    const model = row.model;
    if (smartIds) {
      row.serviceTiers = combinedTiers(model, smartIds, id => accounts[id]);
      row.defaultServiceTier = null;
      continue;
    }
    const pick = box ? pickCodex(ctx, { model }) : pickAccount(ctx, { model, peek: true });
    const source = accounts[pick?.accountId]?.find(m => m.model === model);
    row.serviceTiers = source?.serviceTiers ?? [];
    row.defaultServiceTier = source?.defaultServiceTier ?? null;
  }
  return [...seen.values()];
}

export function registerCodexModelRoutes(router, { identify }) {
  const codexCtx = codexCtxOf(identify);
  router.on('GET', '/api/codex/models', async (req, res, url) => {
    const ctx = codexCtx(req, res); if (!ctx) return;
    const force = ctx.kind === 'admin' && url.searchParams.get('force') === '1';
    wakeSpeedCatalogs(ctx);
    const box = boxed(ctx), ids = (box ? seatChoices(ctx) : reachable(ctx, listAccounts())).map((a) => a.id);
    const accounts = {};
    // 进沙箱的成员看他自己那个进程拉到的；还没起过的，服主的号先给主机这边已经有的
    const read = async (id) => (box ? await modelsFor(seatOf(ctx, id)?.key) || cachedModels(id) : modelsFor(id, { force }));
    await Promise.all(ids.map(async (id) => { try { accounts[id] = await read(id); } catch { accounts[id] = null; } }));
    replyJson(res, 200, { accounts, merged: menuModels(ctx, ids, accounts), hub: hubCatalog(ctx) });
  });
}

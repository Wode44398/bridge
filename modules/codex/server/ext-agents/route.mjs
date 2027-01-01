import { fitEffort } from '@bridge/core/collab/models.mjs';
import { agentPolicy } from '@bridge/core/runtime/dispatch-agents.mjs';
import { codexEfforts } from '../hub/catalog.mjs';
import { serverForTurn, serverForThread } from '../pool/index.mjs';
import { smartRouting } from '../pool/router.mjs';
import { cachedModels, modelsFor } from '../models/catalog.mjs';
import { effectiveSpeed, normSpeed, poolSpeeds } from '../models/speed.mjs';
import { hubCatalog, hubEffort, hubThreadRoute, hubTurnModel, hubRoute, resolveHubModel } from '../hub/provider.mjs';

// 模型中心的代理不具备 Codex 官方的两种运行模式。
export const NOT_FOR_AGENTS = new Set(['ultra', 'persistent']);

/** 此刻不能派的原因（给模型看）；能派回 ''。 */
export function whyNoExternal(ctx) {
  const p = agentPolicy(ctx, 'codex');
  return p.subagent && p.pool === 'hub' ? '' : '用户没有允许派模型中心的型号（设置 › Codex › 子智能体调用策略 › 可用模型）。改用 spawn_agent。';
}

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
/** 型号名 → 「<服务>/<型号>」。也认型号本名和显示名，指得出唯一一个才算。 */
export function pickModel(ctx, want) {
  if (resolveHubModel(want, ctx)) return String(want);
  const all = hubCatalog(ctx).flatMap((s) => s.models.map((m) => ({ ...m, service: s.name })));
  const hits = all.filter((m) => same(m.model, want) || same(m.label, want));
  if (hits.length === 1) return hits[0].id;
  const list = (hits.length ? hits : all).slice(0, 60).map((m) => `${m.id}（${m.label} · ${m.service}）`).join('\n');
  throw new Error(!all.length ? '模型中心里没有给 Codex 用的模型。' : `${hits.length ? `有 ${hits.length} 个型号叫「${want}」` : `模型中心里没有「${want}」`}，model 要写下面左边的完整写法：\n${list}`);
}

export function pickEffort(spec, want) {
  const levels = codexEfforts(spec?.efforts).filter((e) => !NOT_FOR_AGENTS.has(e));
  return (levels.length && want && fitEffort(want, levels)) || hubEffort(spec, NOT_FOR_AGENTS.has(want) ? '' : want, 'medium');
}

export function workerServer(ctx, worker) {
  return worker.accountId ? serverForThread(ctx, { accountId: worker.accountId })?.server : hubThreadRoute(ctx)?.server;
}

export async function workerRoute(ctx, gen, args, old, nested) {
  const tier = args.tier || (!args.model && !old ? 'normal' : '');
  const pick = tier && !gen.promptOff?.has('dispatch') ? (await import('../dispatch.mjs')).dispatchPick(ctx, gen.accountId, tier) : null;
  const want = args.model || old?.model || pick?.model || gen.workerModel;
  if (!want) throw new Error('请指定子任务模型或难度档。');
  const speed = args.speed ?? old?.requested ?? old?.speed ?? pick?.speed ?? 'standard';
  const effort = args.reasoning_effort || old?.effort || pick?.effort || '';
  const ultra = !nested && (args.ultra ?? old?.ultra ?? pick?.ultra ?? false);
  if (old?.model && args.model && old.model !== args.model && old.accountId) throw new Error('复用子线程时不能切换所属模型。');
  // 复用时由台账锁定账号和通道。名称带服务前缀的型号始终按模型中心权限核验。
  const official = old ? !!old.accountId : /^gpt-[a-z0-9.-]+$/i.test(want) || cachedModels(gen.accountId)?.some(m => m.model === want);
  if (!official) {
    const no = whyNoExternal(ctx);
    if (no) throw new Error(no);
    const model = pickModel(ctx, want);
    const spec = resolveHubModel(model, ctx)?.spec;
    if (ultra || ['ultra', 'persistent'].includes(effort)) throw new Error('该模型中心任务不支持 Ultra 或 Persistent。');
    const level = pickEffort(spec, effort);
    const target = hubTurnModel(ctx, model, speed, level);
    return { route: hubRoute(ctx, { model }), model, effort: level, turnModel: target.turnModel, speed: target.tier || 'standard', requested: speed };
  }
  const accountId = old?.accountId || (smartRouting(ctx) ? null : gen.accountId);
  const route = await serverForTurn(ctx, { accountId, model: want, speed: normSpeed(speed), sessionId: old?.id });
  await route.server.ensureStarted();
  const catalog = await modelsFor(route.key);
  const row = catalog?.find(m => !m.hidden && (m.model === want || m.id === want));
  if (!row) throw new Error('当前可用账号不支持模型 ' + want);
  const levels = row.supportedReasoningEfforts.map(e => e.effort);
  if (effort && !levels.includes(effort)) throw new Error(row.model + ' 不支持 ' + effort);
  if (ultra && !levels.includes('ultra')) throw new Error(row.model + ' 不支持 Ultra');
  if (old && ultra && !old.ultraCapable) throw new Error('此旧子线程创建时未启用 Ultra，请另开任务。');
  return {
    route, model: row.model, turnModel: row.model, effort: effort || row.defaultReasoningEffort,
    requested: speed, speed: effectiveSpeed(speed, poolSpeeds(row.serviceTiers)) || 'standard',
    accountId: route.accountId, ultra,
  };
}

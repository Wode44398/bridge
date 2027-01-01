import { cacheTtl } from '@bridge/core/model-knowledge/cache-ttl.mjs';
import { resolveHubModel, hubNamed } from '../hub/provider.mjs';
import { splitSpeedSlug } from '../models/speed.mjs';

// Codex 的用量事件只回命中的输入量，不回失效时间。模型中心明确关闭缓存或标成本机的也不排定时器。
export function cacheEstimate(ctx, model, resolve = resolveHubModel) {
  const plain = splitSpeedSlug(String(model || '')).model;
  if (!plain) return { cacheTtlMin: null };
  if (!hubNamed(plain)) return { cacheTtlMin: cacheTtl(plain).minutes };
  const hit = resolve(plain, ctx);
  if (!hit || hit.spec.local || hit.spec.cacheTtl === 0) return { cacheTtlMin: null, cacheDisabled: true };
  const host = hit.service.upstream || '';
  const estimate = cacheTtl(hit.model, { host });
  if (estimate.source === 'local') return { cacheTtlMin: null, cacheDisabled: true };
  return { cacheTtlMin: cacheTtl(hit.model, { host, user: hit.spec.cacheTtl }).minutes };
}

// 与 Claude 相同，只在最后一次用量回报之后的空闲期动一次，保留最多六分钟给压缩本身。
export function idleWindow(usage, setting) {
  if (!usage?.updatedAt || usage.cacheDisabled) return null;
  const ttl = (Number(setting) || usage.cacheTtlMin) * 60_000;
  if (!(ttl >= 180_000 && ttl <= 1440 * 60_000)) return null;
  const expires = usage.updatedAt + ttl;
  return { expires, at: expires - Math.min(360_000, ttl / 4) };
}

export function longChat(usage) {
  if (!usage) return false;
  // 旧会话没有记录首轮开销，保守扣掉固定说明与工具占用，避免单凭一大段提示词触发压缩。
  const basis = usage.baseTokens || Math.max(50_000, Object.values(usage.parts || {}).reduce((a, b) => a + b, 0));
  return usage.usedTokens - basis - (usage.recallTokens || 0) >= 80_000;
}

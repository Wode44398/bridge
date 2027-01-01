// 实测总数只来自最近一次模型调用。把预览中的固定部分按首轮开销校准，剩余归入消息（含工具结果）。
// 按累计值取整，这样各项相加恰好是已用量，压缩后或预估偏大时也不会溢出。
const count = n => Number.isFinite(n) && n > 0 ? Math.round(n) : 0;

export function contextRows(ctx, preview) {
  const used = count(ctx?.used);
  if (!used) return [];
  const from = ctx.draft ? ctx : preview;
  const parts = from?.parts || ctx.parts;
  if (!parts) return [];
  const weights = ['instructions', 'tools', 'skills', 'memory'].map(key => {
    const n = count(parts[key]);
    // 预览用今天的清单，已建立的线程则一直用自己的动态工具。只补上预览里其余的原生工具。
    if (key === 'tools' && !ctx.draft && ctx.parts?.tools > 0 && from?.dynamicToolTokens != null) {
      return { key, n: count(ctx.parts.tools) + Math.max(0, n - count(from.dynamicToolTokens)) };
    }
    return { key, n: from?.partial && !n ? count(ctx.parts?.[key]) : n };
  });
  const sum = weights.reduce((total, r) => total + r.n, 0);
  if (!sum) return [];
  const recall = Math.min(used, count(ctx.recallTokens));
  const available = used - recall;
  const measured = count(ctx.baseTokens) || (from?.measured && count(from.used));
  const budget = ctx.draft && !ctx.partial ? available : Math.min(available, measured || sum);
  let cumulative = 0, previous = 0;
  const rows = weights.map(({ key, n }) => {
    cumulative += n;
    const target = Math.round(budget * cumulative / sum);
    const tokens = target - previous + (key === 'memory' ? recall : 0);
    previous = target;
    return { key, tokens };
  });
  if (available > budget) rows.push({ key: ctx.draft ? 'unattributed' : 'messages', tokens: available - budget });
  return rows.filter(row => row.tokens > 0);
}

export function cacheStage(ctx, prefs, busy, now) {
  if (!ctx?.updatedAt || ctx.cacheDisabled || busy || ctx.draft || prefs?.cacheExpiry === 'off') return null;
  const ttl = (Number(prefs?.cacheMinutes) || ctx.cacheTtlMin) * 60_000;
  if (!(ttl > 0) || ttl > 86_400_000) return null;
  const remaining = ctx.updatedAt + ttl - now;
  if (remaining > Math.min(360_000, ttl / 4)) return null;
  const long = ctx.used - (ctx.baseTokens || 0) - (ctx.recallTokens || 0) >= 20_000;
  return { long, minutes: Math.max(0, Math.ceil(remaining / 60_000)) };
}

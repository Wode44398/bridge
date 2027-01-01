import { onRegistryChange } from '../pool/accounts.mjs';
import { behaviorSettings } from '../settings.mjs';
import { idleWindow, longChat } from './cache.mjs';

// 定时只留归属和本轮标识，不留完整事件缓冲。重启后不补跑已经错过的压缩。
const timers = new Map();
const keyOf = (ctx, sid) => ctx.key + '|' + sid;

export function cancelIdleCompact(ctx, sid) {
  if (!sid || !ctx?.key) return;
  const key = keyOf(ctx, sid);
  clearTimeout(timers.get(key)?.timer);
  timers.delete(key);
}

onRegistryChange(why => {
  if (why !== 'settings' || !timers.size) return;
  const next = behaviorSettings();
  for (const entry of timers.values()) {
    if (next.cacheExpiry !== 'compact' || next.cacheMinutes !== entry.minutes) cancelIdleCompact(entry.ctx, entry.sid);
  }
});

async function compact(entry, valid) {
  const { compactIfIdle } = await import('../threads/ops.mjs');
  const { hasRecovery, agentsPending } = await import('../recovery/state.mjs');
  return compactIfIdle(entry, () => valid() && !hasRecovery(entry.ctx, entry.sid) && !agentsPending(entry.ctx, entry.sid));
}

export function scheduleIdleCompact(ctx, gen, run = compact) {
  const sid = gen.sessionId;
  if (ctx?.kind !== 'admin' || !ctx.key || !sid || ctx.snap || ctx.sandbox || gen.source !== 'chat'
    || gen.family || gen.unattended || gen.abort?.signal.aborted || gen.goesOn || gen.stopText) return false;
  const { cacheExpiry, cacheMinutes: minutes } = behaviorSettings();
  if (cacheExpiry !== 'compact') return false;
  const end = gen.events.findLast(e => ['done', 'error', 'interrupted'].includes(e.type));
  if (end?.type !== 'done' || end.adopted || end.isError || end.status !== 'completed') return false;
  const usage = gen.events.findLast(e => e.type === 'context-usage')?.contextUsage;
  const window = idleWindow(usage, minutes);
  if (!window || window.at <= Date.now() || !longChat(usage)) return false;
  const turnId = gen.continues || gen.rootTurnId || gen.turnId;
  if (!turnId || !gen.accountId) return false;
  cancelIdleCompact(ctx, sid);
  const entry = { ctx, sid, minutes, turnId, account: gen.accountId, updatedAt: usage.updatedAt };
  const key = keyOf(ctx, sid);
  const valid = () => {
    const prefs = behaviorSettings();
    return timers.get(key) === entry && Date.now() < window.expires
      && prefs.cacheExpiry === 'compact' && prefs.cacheMinutes === minutes;
  };
  entry.timer = setTimeout(async () => {
    try { if (valid()) await run(entry, valid); }
    catch (error) { console.warn('[codex] 空闲压缩未执行', error?.message || error); }
    finally { if (timers.get(key) === entry) timers.delete(key); }
  }, window.at - Date.now());
  entry.timer.unref?.();
  timers.set(key, entry);
  return true;
}

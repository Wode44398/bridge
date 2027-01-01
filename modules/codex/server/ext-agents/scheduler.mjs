import { setTimeout as delay } from 'node:timers/promises';
import { behaviorSettings } from '../settings.mjs';
import { serverForThread } from '../pool/index.mjs';

// 所有批次、单项、Ultra 的再委派共享父会话的预算。窗口只限制新启动，不阻塞后续执行。
const budgets = new Map();
const WINDOW = 100;
export function pace(width, lag, throttled) {
  return throttled || lag > 60 ? Math.max(1, Math.floor(width / 2)) : lag < 20 ? Math.min(8, width + 1) : width;
}

async function nativeCount(b, server, session) {
  if (!server || ![...server.runningThreads].some(id => !server.turns.has(id))) return 0;
  if (!b.check || Date.now() >= b.refreshAt) {
    b.refreshAt = Date.now() + 500;
    b.check = import('../subagents/index.mjs').then(m => m.activeChildCount(server, session));
  }
  return b.check;
}

export async function withSlot(ctx, gen, signal, work, nested = false) {
  const key = gen.sessionId;
  const server = serverForThread(ctx, { accountId: gen.accountId })?.server;
  const limit = server?.threadSubagentLimit?.get(key) || Number(behaviorSettings().subagentLimit) || 3;
  let b = budgets.get(key);
  if (!b) {
    b = { used: 0, users: 0, width: 8, starts: 0, until: 0, cool: 0, refreshAt: 0 };
    budgets.set(key, b);
  }
  b.users++;
  let owned = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      if (gen.done) throw new Error('父任务已结束');
      const native = await nativeCount(b, server, key);
      signal.throwIfAborted();
      const now = Date.now();
      if (b.used + native >= limit) {
        // 全部槽位都在等自己的下级会形成死锁。嵌套请求没有余量时让上级自己完成。
        if (nested) throw new Error('无空闲子任务名额，请直接完成此项');
        await delay(100, undefined, {signal});
        continue;
      }
      if (now < b.cool || (now < b.until && b.starts >= b.width)) {
        const wait = Math.max(b.cool, b.until) - now;
        await delay(wait, undefined, {signal});
        continue;
      }
      if (now >= b.until) {
        if (b.until && b.starts >= b.width) b.width = pace(b.width, now - b.until, false);
        b.until = now + WINDOW;
        b.starts = 0;
      }
      b.starts++; b.used++; owned = true; break;
    }
    const throttle = () => {
      b.width = pace(b.width, 0, true);
      b.cool = Date.now() + 1500;
    };
    return await work(throttle);
  } finally {
    if (owned) b.used--;
    if (!--b.users) budgets.delete(key);
  }
}

// App 内更新卡的判断（纯函数，状态与界面在 updatePrompt.svelte.js / components/UpdateCard.svelte）。

/** 切回前台时，距上次检查不足这么久就不再问服务器 */
export const VISIBLE_GAP = 10 * 60_000;

export const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };

/**
 * 总线（重）连上时要不要检查：服务器报的版本名既不是装着的这一版、也不是上次已经问过的那一版才查。
 * 不能只等「服务器正在重启」那条推送：停掉进程再拉起的重启方式不发它，手机只看得到断线重连。
 */
export const helloWantsCheck = (serverVersion, { mine = '', checked = '' } = {}) => !!serverVersion && serverVersion !== mine && serverVersion !== checked;

export const visibleWantsCheck = (now, checkedAt) => now - (checkedAt || 0) >= VISIBLE_GAP;

/** 选过「稍后」的当天不再弹，换了更新的版本也一样 */
export const shouldOffer = (latest, { mine = 0, later = '', now = 0 } = {}) => !!latest && latest.available !== false && (latest.code || 0) > mine && later !== dayOf(now);

export const MISS_MAX = 9;
/**
 * 卡片跟着 App 的下载状态走（每秒读一次）。none 连着 MISS_MAX 次才算没下成：入队排在界面线程上，启动时忙，头几秒读到的就是 none。
 * @returns {{ phase: 'downloading' | 'ready' | 'failed', pct: number, misses: number }}
 */
export function nextPhase(prev, st, code) {
  if (st?.state === 'ready' && st.code === code) return { phase: 'ready', pct: 1, misses: 0 };
  if (st?.state === 'downloading' && st.code === code) return { phase: 'downloading', pct: Math.max(0, Math.min(1, (st.pct || 0) / 100)), misses: 0 };
  const misses = prev.misses + 1;
  return misses >= MISS_MAX ? { phase: 'failed', pct: 0, misses } : { ...prev, misses };
}

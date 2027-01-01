// 每条线程派出了哪些子智能体（名册），按线程 id 缓存。
// 主线程上每来一次子智能体的活动就重读；还有在进行的，隔几秒读一次（它们可能比主线程这一轮跑得久，那时没有活动可等）。

import { codexApi } from '../api.js';
import { codex } from '../store/state.svelte.js';
import { errText } from '../store/sessions.svelte.js';
import { agentActive } from './view.js';
import { sampleUsage } from './workflow.js';

const POLL_MS = 4000;
const EMPTY = Object.freeze({ list: [], loaded: false, error: '' });

const rosters = $state({});

export const rosterOf = (sid) => (sid && rosters[sid]) || EMPTY;
export const agentOf = (sid, id) => rosterOf(sid).list.find((a) => a.id === id) || null;
export const activeCount = (sid) => rosterOf(sid).list.filter(agentActive).length;

const inflight = new Map();   // sid -> Promise
const again = new Set();      // 读到一半又有新活动的：读完再读一次

export function loadRoster(sid) {
  if (!sid) return Promise.resolve();
  if (inflight.has(sid)) { again.add(sid); return inflight.get(sid); }
  rosters[sid] ||= { list: [], loaded: false, error: '' };
  const job = codexApi.agents(sid).then(
    (r) => {
      const list = r?.agents || [];
      Object.assign(rosters[sid], { list, subagentLimit: r?.subagentLimit ?? null, ...sampleUsage(rosters[sid], list, Date.now()), loaded: true, error: '' });
    },
    (e) => { rosters[sid].error = errText(e); },
  ).finally(() => {
    inflight.delete(sid);
    if (again.delete(sid)) loadRoster(sid);
  });
  inflight.set(sid, job);
  return job;
}

/**
 * 让名册跟着正在看的线程走。在组件初始化时调一次：
 *   sid()    正在看的线程 id
 *   pulse()  主线程上子智能体活动的条数（变了就重读；0 = 这条线程没派过，不读）
 *   open()   列表正开着（没派过的也读一次，老线程的活动可能还没翻出来）
 */
export function followRoster({ sid, pulse, open }) {
  $effect(() => {
    const id = sid();
    if (!id || !(pulse() || open())) return;
    // 切换账号后，即使所有任务都已结束，原账号上可续跑的范围也会改变。
    void codex.threads[id]?.accountId;
    // 活动常常几条连着来，攒一下
    const timer = setTimeout(() => loadRoster(id), 250);
    return () => clearTimeout(timer);
  });
  $effect(() => {
    const id = sid();
    const roster = rosterOf(id);
    if (!id || !(activeCount(id) || ((open() || pulse()) && (roster.error || roster.list.some(a => a.status === 'unknown'))))) return;
    const timer = setInterval(() => { if (!document.hidden) loadRoster(id); }, POLL_MS);
    return () => clearInterval(timer);
  });
}

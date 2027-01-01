// 子智能体（Codex 自己派生的子线程）：列表、转录、实时流；停止与续跑见 control.mjs。
// 派到模型中心的（ext-agents/）是另一个进程里的线程，名册照台账给，转录同一套。
// 子线程不在会话台账里：沿 Codex 记的父线程一路往上，必须到达调用者指定且拥有的会话。

import { sseWrite, startHeartbeat, writeSseHeaders } from '@bridge/core/runtime/sse.mjs';
import { threadOf } from '../threads/ops.mjs';
import { threadKnown } from '../ownership.mjs';
import { THREAD_RE } from '../pool/homes.mjs';
import { touch } from '../pool/hosts.mjs';
import { workerServer } from '../ext-agents/route.mjs';
import { resolveHubModel } from '../hub/provider.mjs';
import { canDispatchExternal } from '../tools/index.mjs';
import { whyNoExternal } from '../ext-agents/run.mjs';
import { agentPath, extAgent, extAgentsOf } from '../ext-agents/ledger.mjs';

import { pastRoutes } from './homes.mjs';
import { slimTurn } from './slim.mjs';

const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const LIST_PAGE = 100;
// 旧进程可能忽略 ancestorThreadId，且来自成员进程的游标不可信。
const MAX_PAGES = 256;
const STATUS_READERS = 8;
const MAX_DEPTH = 12;
const TURN_PAGE = 10;
// 一轮结束后先别断：主智能体常常马上又派下一件事
const LINGER_MS = 8_000;

const spawnOf = (thread) => {
  const sub = thread?.source?.subAgent || thread?.source?.subagent;
  return (sub && typeof sub === 'object' && sub.thread_spawn) || null;
};
const childOf = (thread, rootId) => {
  const parent = thread?.parentThreadId, spawn = spawnOf(thread);
  if (!parent || (spawn?.parent_thread_id && spawn.parent_thread_id !== parent)) return null;
  // thread/list 与冷读可能填子线程自己的 sessionId，热读则填根线程。归属以完整父链为准。
  if (thread.sessionId && thread.sessionId !== thread.id && thread.sessionId !== rootId) return null;
  return parent;
};
const ms = (sec) => (Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0);

// 停下来的子智能体是做完、被中断还是失败，要看它最后一轮。结束了的轮不会再变，按最后活动时间记住（只记结束了的）
const ENDS = new Map([['completed', 'done'], ['failed', 'error'], ['interrupted', 'stopped']]);
// 刚派出、还没开轮，或读名册的这一刻正好开轮：先算在跑，界面过几秒会再读一次。真是没做完就断了的，过了这一会儿才下结论
const SETTLE_MS = 15_000;
const KEEP_MAX = 8192;
const ends = new Map();
const keep = (map, key, value) => { map.set(key, value); if (map.size > KEEP_MAX) map.delete(map.keys().next().value); return value; };

const endKey = (server, thread) => [server.id, server.readyAt, thread.id, thread.updatedAt, server.agentLive?.lastTurns?.get(thread.id)].join('|');

async function endOf(server, thread, fresh) {
  const key = endKey(server, thread);
  if (!fresh && ends.has(key)) return ends.get(key);
  const r = await server.request('thread/turns/list', { threadId: thread.id, limit: 1, itemsView: 'notLoaded', sortDirection: 'desc' }, 15_000).catch(() => null);
  if (!r) return { status: 'unknown', turnId: '' };
  const last = r.data?.[0], turnId = last?.id || '';
  const status = ENDS.get(last?.status);
  if (status) return keep(ends, key, { status, turnId });
  if (last && last.status !== 'inProgress') return { status: 'unknown', turnId };
  return { status: server.runningThreads.has(thread.id) || Date.now() - ms(thread.updatedAt) < SETTLE_MS ? 'running' : 'stopped', turnId };
}

/** running | waiting（等批准或回答）| done | stopped | error */
async function statusOf(server, thread, fresh) {
  const st = thread.status || {};
  if (st.type === 'active' || server.runningThreads.has(thread.id)) {
    ends.delete(endKey(server, thread));
    return { status: st.type === 'active' && st.activeFlags?.length ? 'waiting' : 'running', turnId: '' };
  }
  const end = await endOf(server, thread, fresh);
  return st.type === 'systemError' && end.status !== 'done' ? { ...end, status: 'error' } : end;
}

/** 一个进程里某线程的全部后代。老版本 Codex 不认 ancestorThreadId、会把普通会话也列出来，所以按父线程再核一遍。 */
async function descendants(server, rootId) {
  const all = new Map();
  const seen = new Set();
  let cursor = null;
  do {
    const r = await server.request('thread/list', { ancestorThreadId: rootId, limit: LIST_PAGE, sortKey: 'created_at', sortDirection: 'asc', ...(cursor ? { cursor } : {}) }, 20_000);
    for (const t of r?.data || []) if (t?.id) all.set(t.id, t);
    cursor = r?.nextCursor || null;
    if (cursor && (seen.has(cursor) || seen.size >= MAX_PAGES - 1)) throw err(502, 'Codex 子线程分页异常');
    if (cursor) seen.add(cursor);
  } while (cursor);
  const depthOf = (t) => {
    let cur = t;
    for (let d = 1; cur && d <= MAX_DEPTH; d++) {
      if (cur.id === rootId || threadKnown(cur.id)) return 0;
      const parent = childOf(cur, rootId);
      if (parent === rootId) return d;
      cur = parent && all.get(parent);
    }
    return 0;
  };
  return [...all.values()].map((t) => ({ t, depth: depthOf(t) })).filter((x) => x.depth);
}

/** 重载父线程前先查完整名册。无法确定时保留现场，不能粗暴卸下仍有子任务的线程。 */
export async function activeChildCount(server, rootId) {
  const children = await descendants(server, rootId);
  return children.filter(({ t }) => t.status?.type === 'active' || server.runningThreads.has(t.id) || server.agentLive?.current(t.id)).length;
}

export async function hasActiveChildren(server, rootId) {
  try {
    const children = await descendants(server, rootId);
    return children.some(({ t }) => t.status?.type === 'active' || server.runningThreads.has(t.id) || server.agentLive?.current(t.id));
  } catch { return true; }
}

// 名册只在少量线程上保留实时输出。即使输出已被回收，仍可核对运行中的轮次。
export function runningChildTurn(server, id) {
  if (!server.runningThreads.has(id) || server.turns?.has?.(id)) return '';
  return server.agentRequests?.turnId(id) || server.agentLive?.lastTurns?.get(id) || server.agentLive?.current(id)?.turnId || '';
}

const resumable = (status) => status === 'stopped' || status === 'error';

async function agentRow(server, { t, depth }, fresh) {
  const spawn = spawnOf(t);
  const end = await statusOf(server, t, fresh);
  const live = server.agentLive?.current(t.id);
  const current = runningChildTurn(server, t.id);
  const status = current && end.status !== 'waiting' ? 'running' : end.status;
  const turnId = current || end.turnId;
  return {
    id: t.id, parentId: t.parentThreadId, depth,
    path: spawn?.agent_path || '', nick: t.agentNickname || spawn?.agent_nickname || '', role: t.agentRole || spawn?.agent_role || '',
    model: t.model || '', effort: t.reasoningEffort || '',
    status, turnId,
    canStop: !!current,
    canResume: resumable(status) && !!turnId,
    createdAt: ms(t.createdAt), updatedAt: ms(t.updatedAt), startedAt: live?.startedAt || 0,
    ...server.agentLive?.usage?.(t.id),
    step: live ? server.agentLive.step(t.id) : null,
  };
}

const active = (rows) => rows.some((a) => a.status === 'running' || a.status === 'waiting');
const lastRows = new Map();   // `进程|会话` -> 上次读到的

export async function rowsIn(server, sessionId, fresh) {
  const children = await descendants(server, sessionId);
  const rows = new Array(children.length);
  // 首次打开大型名册时，逐个线程确认末轮状态，限制同时在途的 RPC。
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(STATUS_READERS, children.length) }, async () => {
    while (next < children.length) {
      const i = next++;
      rows[i] = await agentRow(server, children[i], fresh?.has(children[i].t.id));
    }
  }));
  // 有人看着它们跑，这个进程就不算闲置
  if (active(rows)) touch(server.id);
  const key = `${server.id}|${sessionId}`;
  lastRows.set(key, rows);
  if (lastRows.size > 128) lastRows.delete(lastRows.keys().next().value);
  return rows;
}

/** 以前待过的号：进程停着、上次读到时又都停下来了，就用那一份，不为隔几秒一次的刷新把它反复拉起来。 */
export async function rowsInPast(server, sessionId, fresh) {
  const last = lastRows.get(`${server.id}|${sessionId}`);
  return last && !server.ready && !active(last) && !last.some(a => fresh?.has(a.id)) ? last : rowsIn(server, sessionId, fresh);
}

/** 派到模型中心的那几个，形状同 agentRow。状态在台账里，不为看名册把那个进程拉起来。 */
async function externalRows(ctx, thread) {
  const { sessionId } = thread;
  const list = extAgentsOf(ctx, sessionId);
  if (!list.length) return [];
  // 旧会话可经工具更新清单继续派模型中心任务，侧车记录的初次工具形态不足以判断。
  const allowed = list.some(a => resumable(a.status))
    && await canDispatchExternal(ctx, thread).catch(() => false);
  const routes = new Map(), hubAllowed = !whyNoExternal(ctx);
  return list.map((a) => {
    const key = a.accountId || 'hub';
    if (!routes.has(key)) {
      const server = workerServer(ctx, a);
      const asks = new Set([...(server?.serverRequests?.values() || [])].map(r => r.threadId));
      routes.set(key, { server, asks });
    }
    const { server, asks } = routes.get(key);
    const on = a.status === 'running';
    return {
      id: a.id, parentId: sessionId, depth: 1, path: agentPath(a.name), nick: '', role: '', model: a.model, effort: a.effort,
      speed: a.speed, requestedSpeed: a.requested, ultra: a.ultra, managed: !!a.accountId, ...server?.agentLive?.usage?.(a.id),
      status: on && asks.has(a.id) ? 'waiting' : a.status,
      turnId: a.turnId || '', canStop: on && !!a.turnId && server?.activeTurnId(a.id) === a.turnId,
      canResume: resumable(a.status) && allowed && (a.accountId ? !!server : hubAllowed && !!resolveHubModel(a.model, ctx)),
      createdAt: a.at, updatedAt: a.updatedAt, startedAt: on ? a.startedAt : 0, step: on ? server?.agentLive?.step(a.id) || null : null,
    };
  });
}

/** 一个会话派出的全部子智能体（含子智能体再派出的），按建立先后。 */
export async function listAgents(ctx, { session } = {}, fresh) {
  const t = threadOf(ctx, session);
  const [here, ...past] = await Promise.all([rowsIn(t.server, t.sessionId, fresh), ...pastRoutes(ctx, t).map((r) => rowsInPast(r.server, t.sessionId, fresh).catch(() => []))]);
  const agents = new Map();
  // 换号只迁移主线程。旧号上仍在运行的子任务可原地停止，当前号的父线程却不能按 UUID 续跑它。
  const previous = past.flat().map(a => a.canResume ? { ...a, canResume: false, resumeBlocked: 'other-account' } : a);
  for (const a of [...here, ...previous, ...await externalRows(ctx, t)]) if (!agents.has(a.id)) agents.set(a.id, a);
  return {
    agents: [...agents.values()].sort((a, b) => a.createdAt - b.createdAt),
    // 只报告线程实际加载的覆盖值，跟随官方或尚未载入时不猜测。
    subagentLimit: t.server.threadSubagentLimit?.get(t.sessionId) ?? null,
  };
}

/** 必须到达指定会话。即便同属一个身份，也不能用其他会话的子线程号操作。 */
async function descends(server, agent, sessionId) {
  let cur = agent;
  const seen = new Set();
  for (let i = 0; i < MAX_DEPTH; i++) {
    if (seen.has(cur) || threadKnown(cur) || !THREAD_RE.test(cur)) return false;
    seen.add(cur);
    const r = await server.request('thread/read', { threadId: cur, includeTurns: false }, 15_000).catch(() => null);
    const parent = childOf(r?.thread, sessionId);
    if (!parent || r.thread.id !== cur) return false;
    if (parent === sessionId) return true;
    cur = parent;
  }
  return false;
}

/** 会话 + 子智能体 → 记录所在的进程；不是他的、找不到都回 404。 */
export async function serverOfAgent(ctx, { session, agent }) {
  const t = threadOf(ctx, session);
  const id = typeof agent === 'string' ? agent : '';
  if (!THREAD_RE.test(id) || id === t.sessionId || threadKnown(id)) throw err(404, '没有这个子智能体');
  const external = extAgent(ctx, id);
  if (external) {
    if (external.parent !== t.sessionId) throw err(404, '没有这个子智能体');
    const server = workerServer(ctx, external);
    if (server) return { id, server, external };
  }
  for (const { server } of [t, ...pastRoutes(ctx, t)]) {
    touch(server.id);
    if (await descends(server, id, t.sessionId)) return { id, server };
  }
  throw err(404, '没有这个子智能体');
}

async function turnsPage(server, id, cursor = null) {
  const r = await server.request('thread/turns/list', { threadId: id, limit: TURN_PAGE, itemsView: 'full', sortDirection: 'desc', ...(cursor ? { cursor: String(cursor) } : {}) }, 30_000);
  return { turns: (r?.data || []).map(slimTurn), nextCursor: r?.nextCursor || null };
}

/** 更早的轮（最新的在前，cursor 原样回传）。 */
export async function agentTurns(ctx, { session, agent, cursor = null } = {}) {
  const { id, server } = await serverOfAgent(ctx, { session, agent });
  return turnsPage(server, id, cursor);
}

/**
 * 转录的实时流：先发一份最近几轮的快照，再接着发新的条目与文字；没在跑就发完快照结束。事件：
 *   snapshot { turns, nextCursor, running, turnId, startedAt }
 *   turn { turnId, startedAt } / item { turnId, done, item } / delta { itemId, field:'text'|'summary'|'output', part, delta }
 *   turn-end { turnId, status, error, completedAt, durationMs } / idle（正常结束，断线没有这一条）
 */
export async function streamAgent(ctx, { session, agent } = {}, res) {
  const { id, server } = await serverOfAgent(ctx, { session, agent });
  const live = server.agentLive;
  // 先登记再读历史：读的这一会儿里来的事件攒着，不漏
  const early = [];
  let push = (ev) => early.push(ev);
  const off = live.watch(id, (ev) => push(ev));
  let page;
  try { page = await turnsPage(server, id); } catch (e) { off(); throw e; }
  if (res.destroyed || res.writableEnded) { off(); return; }

  writeSseHeaders(res);
  const hb = startHeartbeat(res);
  let linger = null;
  const close = () => { clearInterval(hb); clearTimeout(linger); off(); };
  res.on('close', close);
  const idle = () => { sseWrite(res, { type: 'idle' }); close(); res.end(); };
  const settle = (wait = LINGER_MS) => { clearTimeout(linger); linger = setTimeout(idle, wait); linger.unref?.(); };

  const now = live.current(id);
  sseWrite(res, { type: 'snapshot', ...page, running: !!now, turnId: now?.turnId || '', startedAt: now?.startedAt || 0 });
  // 攒着的只补已完成的条目与轮的边界；进行中的按此刻的完整内容各发一份，增量已经并在里面
  for (const ev of early) if (ev.type === 'turn' || ev.type === 'turn-end' || (ev.type === 'item' && ev.done)) sseWrite(res, ev);
  for (const item of now?.items || []) sseWrite(res, { type: 'item', turnId: now.turnId, done: false, item });
  push = (ev) => {
    sseWrite(res, ev);
    if (ev.type === 'turn-end') settle();
    else if (ev.type === 'turn') clearTimeout(linger);
  };
  if (!now) settle(early.length ? LINGER_MS : 0);
}

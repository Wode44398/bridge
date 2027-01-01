// 原生子线程与父线程共用连接，但不会创建 bridge 轮。只给确有归属的子请求接审批，
// 不让子线程继承父轮的工具处理器、动态权限、结束信号或待答状态。
import { holdKeepAwake } from '@bridge/core/runtime/keep-awake.mjs';
import { ownsThread, threadKnown } from '../ownership.mjs';
import { THREAD_RE } from '../pool/homes.mjs';
import { defaultServerResponse } from '../runtime/client.mjs';
import { listAppServers } from '../runtime/instances.mjs';
import { askForAgent } from './approvals.mjs';
import { currentAgentContext } from './access.mjs';
import { interruptForChildCard } from '../recovery/state.mjs';

const METHODS = new Set([
  'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'item/tool/requestUserInput', 'mcpServer/elicitation/request',
]);
const MAX_DEPTH = 12;
// 成员进程发来的线程数与轮号都不可信；每人的正常并发远低于名册容量。
const MAX_TRACKED = 8192;
const valid = (id) => typeof id === 'string' && THREAD_RE.test(id);

// 不能用「本连接唯一一轮」猜父线程。parentThreadId 与原生派生记录都要对得上，
// 直到本进程真正跑过的会话；途中遇到另一个已登记的会话就停，不越过它认亲。
async function findRoot(server, child, roots) {
  const seen = new Set();
  let id = child.id, agentPath = '', cwd = '', session = '';
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (seen.has(id) || threadKnown(id) || child.closed) return null;
    seen.add(id);
    const { thread } = await server.request('thread/read', { threadId: id, includeTurns: false }, 5000);
    const spawn = (thread?.source?.subAgent || thread?.source?.subagent)?.thread_spawn;
    const parent = thread?.parentThreadId;
    if (child.closed || thread?.id !== id || !valid(parent) || seen.has(parent) || spawn?.parent_thread_id !== parent) return null;
    // 有的旧记录把本线程号报成 sessionId，仅把额外给出的根号当交叉校验，始终沿派生链找属主。
    if (thread.sessionId && thread.sessionId !== id) {
      if (session && thread.sessionId !== session) return null;
      session = thread.sessionId;
    }
    if (!depth) {
      agentPath = typeof spawn.agent_path === 'string' ? spawn.agent_path.slice(0, 512) : '';
      cwd = typeof thread.cwd === 'string' ? thread.cwd : '';
    }
    if (roots.has(parent)) {
      if (session && session !== parent) return null;
      return { sessionId: parent, root: roots.get(parent), agentPath, cwd };
    }
    id = parent;
  }
  return null;
}

// 一个人的子任务可能还在上一个账号的进程里。只在原连接上按线程和轮号中断，不能停整个共享进程。
async function stopAcrossServers(filter) {
  const counts = await Promise.all(listAppServers().map((s) => s.agentRequests?.stop(filter)));
  return counts.reduce((sum, n) => sum + (n || 0), 0);
}

export async function stopChildTurns(ctx, sessionId) {
  if (!sessionId || !ownsThread(ctx, sessionId)) return 0;
  return stopAcrossServers({ key: ctx.key, sessionId });
}

// 关掉整个成员的 Codex 时指定 key。共享设置发生变化时只撤实际已失权的成员。
export const revokeChildAccess = (key = null) => stopAcrossServers({ key, revoke: true });

export function trackAgentRequests(server, ownerOf) {
  const roots = new Map();       // 连接里实际开过轮的父会话 -> 身份，换号后旧号的子线程也能独立收尾
  const children = new Map();    // 只在原生轮存续期间持有
  const revoked = new Set();
  const unloaded = new Set();    // 父线程换号卸载时，尚未收尾的孙线程仍依赖原连接的归属
  function forget(id) {
    roots.delete(id);
    revoked.delete(id);
    unloaded.delete(id);
  }
  function close(id) {
    const child = children.get(id);
    if (!child) return;
    child.closed = true;
    children.delete(id);
    child.off();
    for (const req of child.pending.values()) req.abort();
    child.release();
    if (!children.size) for (const sid of unloaded) forget(sid);
  }

  function resolve(child) {
    // 读失败不缓存，下次审批或收尾仍可重新确认。
    if (!child.lookup) child.lookup = findRoot(server, child, roots).then((route) => {
      child.route = route;
      return route;
    }).catch(() => null).finally(() => { child.lookup = null; });
    return child.lookup;
  }

  function interrupt(child) {
    if (child.closed) return false;
    for (const req of child.pending.values()) req.abort();
    child.stopping ||= server.request('turn/interrupt', { threadId: child.id, turnId: child.turnId }, 10_000)
      .then(() => true, () => { child.stopping = null; return false; });
    return child.stopping;
  }

  async function stop({ key, sessionId, revoke = false }) {
    const denied = new Set();
    const permissions = new Map();
    for (const [sid, root] of roots) {
      if ((sessionId && sid !== sessionId) || (key && root.key !== key)) continue;
      if (revoke && !key) {
        const lane = JSON.stringify([root.key, root.actor]);
        if (!permissions.has(lane)) permissions.set(lane, !!currentAgentContext(server, root));
        if (permissions.get(lane)) continue;
      }
      denied.add(sid);
      if (revoke) revoked.add(sid);
    }
    if (!denied.size) return 0;
    const stopped = await Promise.all([...children.values()].map(async (child) => {
      const route = child.route || await resolve(child);
      if (!route || !denied.has(route.sessionId) || (key && route.root.key !== key)) return false;
      return interrupt(child);
    }));
    return stopped.filter(Boolean).length;
  }

  function authorized({ root, sessionId }) {
    const owner = ownerOf(sessionId);
    if (revoked.has(sessionId) || !owner || owner.ctx.key !== root.key) return null;
    const ctx = currentAgentContext(server, owner.ctx);
    return ctx && ownsThread(ctx, sessionId) ? ctx : null;
  }

  async function handle(child, req) {
    if (!METHODS.has(req.method)) return undefined;
    const deny = defaultServerResponse(req.method);
    const { itemId, turnId } = req.params;
    if (child.closed || child.stopping || (turnId && turnId !== child.turnId)) return deny;
    const abort = new AbortController();
    child.pending.set(req.id, abort);
    try {
      // 改文件的目标与 diff 只在 item/started，且不同子线程可以使用相同的 itemId。
      const change = req.method === 'item/fileChange/requestApproval' && server.agentLive?.current(child.id)?.items
        .find((i) => i.type === 'fileChange' && i.id === itemId);
      // 中断不必等尚未返回的 thread/read。这个 RPC 之后返回也只供还在等的请求使用。
      const route = child.route || await Promise.race([
        resolve(child), new Promise((done) => abort.signal.addEventListener('abort', () => done(null), { once: true })),
      ]);
      if (!route || abort.signal.aborted) return deny;
      const ctx = authorized(route);
      if (!ctx) { interrupt(child); return deny; }
      const result = await askForAgent(req, {
        ...route, cwd: route.cwd || ownerOf(route.sessionId).cwd, ctx, abort, change, interrupt: () => interrupt(child),
      });
      if (abort.signal.aborted) return deny;
      if (!authorized(route)) { interrupt(child); return deny; }
      return result || deny;
    } catch {
      return deny;
    } finally {
      if (child.pending.get(req.id) === abort) child.pending.delete(req.id);
    }
  }

  function start(id, turnId) {
    if (!valid(id) || typeof turnId !== 'string' || !turnId || turnId.length > 128) return;
    if (children.get(id)?.turnId === turnId) return;
    close(id);
    if (server.turns.has(id)) {
      const owner = ownerOf(id);
      if (owner?.ctx.key && (owner.seat?.key || '') === (server.seat?.key || '')
          && (owner.seat?.key || owner.accountId) === server.id) {
        const { key, kind, user, actor } = owner.ctx;
        unloaded.delete(id);
        roots.delete(id);
        roots.set(id, { key, kind, user, actor });
        if (roots.size > MAX_TRACKED) forget(roots.keys().next().value);
        if (currentAgentContext(server, owner.ctx)) revoked.delete(id);
        else revoked.add(id);
      }
      return;
    }
    if (ownerOf(id) || (server.seat && children.size >= MAX_TRACKED)) return;
    const child = { id, turnId, pending: new Map(), closed: false, release: holdKeepAwake('codex') };
    child.off = server.setThreadRequestHandler(id, (req) => handle(child, req));
    children.set(id, child);
    // 撤权与派发同时发生，晚到的子线程也要中断。
    if (revoked.size) void resolve(child).then((route) => {
      if (route && revoked.has(route.sessionId)) interrupt(child);
    });
  }

  return {
    stop,
    turnId: (id) => children.get(id)?.turnId,
    note(method, params) {
      const id = params.threadId;
      if (method === 'turn/started') start(id, params.turn?.id);
      else if (method === 'serverRequest/resolved') children.get(id)?.pending.get(params.requestId)?.abort();
      else if (method === 'turn/completed' || method === 'thread/closed' || method === 'thread/deleted') {
        close(id);
        if (method === 'thread/deleted' && roots.has(id)) void stop({ sessionId: id, key: roots.get(id).key, revoke: true });
        if (method !== 'turn/completed' && roots.has(id)) {
          if (children.size) unloaded.add(id); else forget(id);
        }
      }
    },
    reset() {
      // 进程断开后，父轮会以失败收尾。必须先阻止它在子卡清除后被当成可自动重试的任务。
      for (const child of children.values()) {
        if (child.pending.size && child.route) interruptForChildCard(child.route.root, child.route.sessionId);
        close(child.id);
      }
      roots.clear();
      revoked.clear();
      unloaded.clear();
    },
  };
}

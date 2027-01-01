// 清单检查不加载线程。更新只在原会话空闲时建立独立分支，不卸载原会话，不改它的 rollout 或原生数据库。
import crypto from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { getLiveGens } from '@bridge/core/runtime/gen.mjs';
import { codexGenKey } from '../agents/codex/gen.mjs';
import { hasUserQueued } from '../agents/codex/adopt.mjs';
import { joinsPrevious } from '../agents/codex/continue-text.mjs';
import { inputText } from '../agents/codex/followup.mjs';
import { hasForkHistory, lastTurn, loadConversation } from '../codex-history.mjs';
import { authorizeProjectPath, getProject } from '../codex-projects.mjs';
import { isEntering } from '../agents/codex/switch.mjs';
import { compactStarting } from '../context/starting.mjs';
import { threadPolicy, threadSetup } from '../agents/codex/thread-setup.mjs';
import { extAgentsOf } from '../ext-agents/ledger.mjs';
import { HUB_ID } from '../hub/provider.mjs';
import { ownsThread, threadAccount, threadKnown, toolUpgradesOf } from '../ownership.mjs';
import { LOCAL_ID, useThreadServer } from '../pool/index.mjs';
import { migrating, waitRolloutSettled } from '../pool/migrate.mjs';
import { agentsPending, hasRecovery } from '../recovery/state.mjs';
import { PROJECTLESS, chatWorkspace } from '../projectless.mjs';
import { isMethodNotFound } from '../runtime/client.mjs';
import { inheritMemoryState } from '../settings/host-memory.mjs';
import { enabledFor, threadSpec } from '../tools/hub.mjs';
import { compareTools } from '../tools/updates.mjs';
import { checkSource, copyToolRollout, toolRollout } from '../tools/rollout.mjs';
import { copyForkImages } from './fork-images.mjs';

const BUSY = '会话正在运行、等待答复或切换账号，请在空闲后重试。';
const QUEUED = '会话仍有排队消息，请在处理完毕后重试。';
const CHILD = '会话仍有运行中的子智能体或后台命令。';
const UNAVAILABLE = '无法核对原生会话记录，原会话已保留。';
const fail = (msg) => Object.assign(new Error(msg), { status: 409 });
const jobs = new Map();

function busy(ctx, t) {
  const { sessionId: id, server: s } = t;
  if (migrating(id) || isEntering(id) || compactStarting(id) || hasRecovery(ctx, id)
    || s.retired || s.turns?.has(id) || s.runningThreads?.has(id)
    || s.holds?.has(id) || s.loadingThreads?.has(id)
    || getLiveGens(codexGenKey(ctx.key)).some(g => g.sessionId === id)) return BUSY;
  if (hasUserQueued(id)) return QUEUED;
  if (agentsPending(ctx, id) || extAgentsOf(ctx, id).some(a => a.status === 'running')) return CHILD;
  return '';
}

async function blocked(ctx, t, start = false) {
  const { sessionId: threadId, server: s } = t;
  const reason = busy(ctx, t);
  if (reason || (!s.ready && !start)) return reason;
  const read = async (method, extra = {}) => {
    try { return await s.request(method, { threadId, ...extra }, 10_000); }
    catch (e) { if (!isMethodNotFound(e)) throw fail(UNAVAILABLE); }
  };
  if ((await read('thread/queue/list', { limit: 1 }))?.data?.length) return QUEUED;
  if ((await read('thread/goal/get'))?.goal?.status === 'active') return '请先暂停当前目标。';
  if (s.loadedThreads?.has(threadId) && (await read('thread/backgroundTerminals/list'))?.data?.length) return CHILD;
  if (s.runningThreads?.size || s.loadedThreads?.has(threadId)) {
    const { hasActiveChildren } = await import('../subagents/index.mjs');
    if (await hasActiveChildren(s, threadId)) return CHILD;
  }
  return busy(ctx, t);
}

// 浏览历史时可在项目不可用时退回身份目录。写入新会话必须重新确认项目和原工作目录。
function checkProject(ctx, t) {
  const c = loadConversation(t.sessionId, ctx.codexHist, { home: null });
  const denied = fail('会话工作目录不可用，请恢复原目录后重试。');
  if (!c || (c.projectId || null) !== (t.project?.id || null)) throw denied;
  if (!c.projectId) return;
  if (c.projectId === PROJECTLESS) {
    if (chatWorkspace(ctx, c).path !== t.cwd) throw denied;
    return;
  }
  const p = getProject(ctx.codexProjects, c.projectId);
  if (!p || p.removed || authorizeProjectPath(ctx, p.path) !== t.cwd) throw denied;
}

async function inspect(ctx, t, settle = false) {
  if (!enabledFor(ctx)) throw fail('服务器未启用 Codex 动态工具。');
  checkProject(ctx, t);
  const read = () => toolRollout(t.home, t.sessionId).catch(() => { throw fail(UNAVAILABLE); });
  let source = await read();
  if (settle && !busy(ctx, t)) {
    await waitRolloutSettled(source.file);
    source = await read();
  }
  const identity = t.project?.id === PROJECTLESS ? { ...ctx, projectless: true } : ctx;
  const spec = await threadSpec(identity, { cwd: t.cwd, viaHub: t.accountId === HUB_ID });
  if (spec.incomplete) throw fail('当前工具清单不完整，请稍后重试。');
  const { changed, added, updated, removed } = compareTools(source.tools, spec.dynamicTools);
  const status = { changed, added, updated, removed, canUpgrade: false };
  if (!changed) return { status };
  const key = crypto.createHash('sha256').update(JSON.stringify([source.id, source.stamp, spec.dynamicTools])).digest('hex');
  for (const existing of toolUpgradesOf(ctx, t.accountId, key)) {
    if (!hasForkHistory(t.sessionId, existing, ctx.codexHist)) continue;
    const prior = await toolRollout(t.home, existing).catch(() => null);
    if (prior && !compareTools(prior.tools, spec.dynamicTools).changed) {
      status.existingSessionId = existing;
      break;
    }
  }
  return { source, spec, key, status };
}

export async function checkToolUpdate(ctx, t) {
  const { status } = await inspect(ctx, t);
  if (status.changed && !status.existingSessionId) {
    const reason = await blocked(ctx, t);
    if (reason) status.reason = reason;
    else status.canUpgrade = true;
  }
  return status;
}

function validate(ctx, t) {
  if (!ownsThread(ctx, t.sessionId) || (threadAccount(t.sessionId) || LOCAL_ID) !== t.accountId
    || useThreadServer(ctx, t).server !== t.server || !enabledFor(ctx) || busy(ctx, t)) throw fail(BUSY);
  checkProject(ctx, t);
}

// 原生完成通知可能先于文件落盘。只分页核对轮号，不把历史里的图片和工具结果全部装入内存。
async function nativeTurns(server, threadId) {
  const ids = [], seen = new Set();
  let cursor = null;
  do {
    const page = await server.request('thread/turns/list', {
      threadId, sortDirection: 'asc', limit: 100, itemsView: 'notLoaded', ...(cursor ? { cursor } : {}),
    }, 15_000);
    for (const turn of page?.data || []) {
      if (!turn.id || turn.status === 'inProgress') throw fail(UNAVAILABLE);
      ids.push(turn.id);
    }
    cursor = page?.nextCursor || null;
    if (cursor && (seen.has(cursor) || seen.size >= 1000)) throw fail(UNAVAILABLE);
    seen.add(cursor);
  } while (cursor);
  if (!ids.length) throw fail(UNAVAILABLE);
  return ids;
}

async function verifyHistory(ctx, t, id) {
  const original = await nativeTurns(t.server, t.sessionId);
  const fork = await nativeTurns(t.server, id);
  const last = lastTurn(t.sessionId, ctx.codexHist);
  const expected = last?.nativeId || last?.turnId;
  if (original.length !== fork.length || original.some((v, i) => v !== fork[i])
    || (expected && !original.includes(expected))) throw fail(UNAVAILABLE);
  // 旧侧车只记整轮的开头，提问答复和换号续跑都属于它。压缩之后若多出一条真实用户消息，侧车还没写完。
  if (expected && original.at(-1) !== expected) {
    const tail = original.length - 1 - original.lastIndexOf(expected);
    if (tail > 50) throw fail(UNAVAILABLE);
    const page = await t.server.request('thread/turns/list', {
      threadId: t.sessionId, sortDirection: 'desc', limit: tail, itemsView: 'full',
    }, 15_000);
    const extraUser = item => item.type === 'userMessage' && (last.nativeId || !joinsPrevious(inputText(item.content)));
    if (page?.data?.length !== tail || page.data.some(turn => !Array.isArray(turn.items) || turn.items.some(extraUser))) throw fail(UNAVAILABLE);
  }
}

async function apply(ctx, t, recordFork) {
  const active = busy(ctx, t);
  if (active) throw fail(active);
  const { source, spec, key, status } = await inspect(ctx, t, true);
  const parentId = t.sessionId;
  if (!status.changed) return { changed: false, sessionId: parentId, parentId };
  if (status.existingSessionId) return { changed: true, sessionId: status.existingSessionId, parentId, reused: true };
  const reason = await blocked(ctx, t, true);
  if (reason) throw fail(reason);
  const id = crypto.randomUUIDv7?.() || crypto.randomUUID();
  if (threadKnown(id) || (t.server.vouch && !await t.server.vouch(id))) throw fail(UNAVAILABLE);
  const policy = threadPolicy(ctx, t.meta);
  const setup = await threadSetup(ctx, {
    projectId: t.project?.id, forkOf: parentId, cwd: t.cwd, server: t.server,
    viaHub: t.accountId === HUB_ID, model: t.meta.model || null,
  });
  if (!setup.tooling || setup.incomplete || compareTools(setup.params.dynamicTools, spec.dynamicTools).changed) {
    setup.onFailed();
    throw fail('工具清单已变化，请重新检查。');
  }
  validate(ctx, t);
  let file, images, undoMemory;
  try {
    file = await copyToolRollout(source, id, spec.dynamicTools, t.seat);
    images = await copyForkImages(ctx, t, id);
    await checkSource(source);
    validate(ctx, t);
    // 原生分页索引由 resume 按新编号创建，只有确实能读回这条分支才能登记归属。
    const actual = await t.server.loadThread(id, { cwd: t.cwd, ...policy, model: t.meta.model || null, thread: setup });
    if (actual !== id) throw fail(UNAVAILABLE);
    await verifyHistory(ctx, t, id);
    if (await blocked(ctx, t)) throw fail(BUSY);
    await checkSource(source);
    validate(ctx, t);
    if (ctx.kind === 'admin') undoMemory = inheritMemoryState(parentId, id);
    return { ...recordFork(ctx, t, { id, setup, policy, toolUpgradeKey: key, rewriteTurns: images?.rewriteTurns }), changed: true };
  } catch (e) {
    // 不触碰未由本次独占创建的文件，也不撤销已登记的分支。
    if (file && !threadKnown(id)) {
      try { undoMemory?.(); } catch {}
      try { await images?.undo(); } catch {}
      if (t.server.loadedThreads?.has(id)) await t.server.deleteThread(id).catch(() => {});
      await unlink(file).catch(() => {});
    }
    if (e.code === 'fork-image-limit' || e.code === 'fork-save') throw e;
    throw fail(e.message === BUSY ? BUSY : UNAVAILABLE);
  }
}

// 两台设备同时确认时共用同一份工作；之后的重复请求靠台账里的指纹识别。
export function applyToolUpdate(ctx, t, recordFork) {
  const key = JSON.stringify([ctx.key, t.accountId, t.sessionId]);
  if (!jobs.has(key)) jobs.set(key, apply(ctx, t, recordFork).finally(() => jobs.delete(key)));
  return jobs.get(key);
}

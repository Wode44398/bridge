// 只有启动了调度器的服务进程可以写台账。命令行工具和测试单独加载 Codex 驱动时不接管服务端的待续任务。
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { readJson, writeJson } from '@bridge/core/jsonfile.mjs';
import { busPublish } from '@bridge/core/runtime/bus.mjs';
import { findGenBySession } from '@bridge/core/runtime/gen.mjs';
import { codexGenKey } from '../agents/codex/gen.mjs';
import { reliabilitySettings } from '../reliability.mjs';
import { SETTINGS } from './policy.mjs';

export const records = new Map();
const children = new Map();
const preparing = new WeakMap();
let store = null;
export const tracking = () => !!store;
export const current = e => !!e && records.get(e.sessionId) === e;
export const isEnabled = (ctx, reason) => reliabilitySettings(ctx)[SETTINGS[reason]] === true;
export const agentsPending = (ctx, sid) => children.get(sid) === ctx.key;
const mine = (ctx, sid) => {
  const e = records.get(sid);
  return e?.key === ctx.key ? e : null;
};
const view = ({ sessionId, turnId, waitId, reason, fireAt, attempt }) => ({ sessionId, turnId, waitId, reason, fireAt, attempt });
const publish = (e, recovery) => busPublish(e.key, { type: 'codex.recovery', sessionId: e.sessionId, recovery });

export function openStore(file, hooks) {
  store = { file, ...hooks };
  // 上次取消或停轮时文件只读，遗留快照不可再作为开轮依据。
  if (existsSync(file + '.invalid')) { flush(); return []; }
  const rows = readJson(file, null)?.entries;
  return Array.isArray(rows) ? rows : [];
}

export function closeStore() {
  clearTimeout(store?.retry);
  store = null;
  records.clear();
  children.clear();
}

export function flush() {
  if (!store) return false;
  clearTimeout(store.retry);
  const ok = writeJson(store.file, { entries: [...records.values()] });
  store.dirty = !ok;
  if (ok) {
    if (existsSync(store.file + '.invalid')) try { unlinkSync(store.file + '.invalid'); } catch {}
  } else {
    // 保留内存中的撤销结果。能写小文件时封住旧快照，磁盘恢复后重写当时的整份状态，绝不重放旧的写请求。
    try { writeFileSync(store.file + '.invalid', ''); } catch {}
    store.retry = setTimeout(flush, 3000);
    store.retry.unref?.();
  }
  store.wake();
  return ok;
}

export const recoverySaved = () => !store?.dirty;
export const SAVE_ERROR = '已在当前服务中停止，未能保存取消状态，正在重试。';

export function put(e) {
  if (!store) return;
  records.set(e.sessionId, e);
  flush();
  if (e.reason && !e.claimed) publish(e, view(e));
}

// 已占 gen 仍未拿到新的物理轮次时，保留上一条可核对的记录。准备阶段再次断电，重启后仍可恢复。
export function claim(e, gen) {
  if (!current(e)) return;
  e.claimed = true;
  preparing.set(e, gen);
  publish(e, null);
  const release = () => drop(e, { taken: true });
  gen.abort.signal.addEventListener('abort', release, { once: true });
  gen.settled.then(release, release);
}

// 所有延迟回调按对象身份认领，旧探测和上一轮的 finally 均不能删掉同一线程后来登记的新任务。
export function drop(e, { taken = false } = {}) {
  if (!current(e)) return false;
  records.delete(e.sessionId);
  if (!taken && e.claimed) preparing.get(e)?.abort.abort();
  flush();
  if (e.reason && !e.claimed) {
    publish(e, null);
    if (!taken) store.abandoned(e);
  }
  return true;
}

export function setAgentsPending(ctx, sid, value) {
  if (!sid || !ctx?.key) return;
  if (value) children.set(sid, ctx.key);
  else if (agentsPending(ctx, sid)) children.delete(sid);
  const e = mine(ctx, sid);
  if (!e) return;
  if (e.reason && value) drop(e);
  else { e.childCard = !!value; flush(); }
}

export function interruptForChildCard(ctx, sid) {
  // 进程退出时子卡会被强制关闭，不能误认作已答复。
  const gen = findGenBySession(codexGenKey(ctx.key), sid);
  gen?.recovery?.close();
  cancelRecovery(ctx, sid);
}

const waiting = e => !!e?.reason && !e.claimed;
export const hasRecovery = (ctx, sid) => waiting(mine(ctx, sid));
export const pendingRecoveries = ctx => [...records.values()].filter(e => waiting(e) && e.key === ctx.key).map(view);

export function cancelRecovery(ctx, sid, turnId = '', waitId = '') {
  const e = mine(ctx, sid);
  return waiting(e) && (!turnId || turnId === e.turnId) && (!waitId || waitId === e.waitId) && drop(e);
}

export function forgetRecoveries(key) {
  for (const e of records.values()) if (e.key === key) drop(e, { taken: true });
  for (const [sid, who] of children) if (who === key) children.delete(sid);
}

export function refreshRecoverySettings(ctx) {
  for (const e of records.values()) if (e.key === ctx.key && !isEnabled(ctx, e.reason || 'restart')) drop(e);
}

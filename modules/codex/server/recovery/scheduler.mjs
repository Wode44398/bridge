// 等待与在跑共用一份原子台账。关机钩子不保证有机会运行，轮次开始、收到停止、出现审批卡时必须同步落盘。
import path from 'node:path';
import { findGenBySession } from '@bridge/core/runtime/gen.mjs';
import { registryDir } from '../pool/accounts.mjs';
import { onLimitsChange } from '../pool/limits.mjs';
import { codexGenKey } from '../agents/codex/gen.mjs';
import { runCodexChat } from '../agents/codex.mjs';
import { MAX_AGE, schedule, SETTINGS } from './policy.mjs';
import { closeStore, current, drop, flush, isEnabled, openStore, put, records } from './state.mjs';
import { releaseReport, resolveRecovery, resume } from './resume.mjs';
import { networkReady } from './probe.mjs';
import { limitChanged } from './windows.mjs';

let running;
const warn = err => console.warn('[codex] 自动继续失败', err?.code || err?.name || 'unknown');

export function startRecovery({ resolve = resolveRecovery, run = runCodexChat, probe = networkReady } = {}) {
  if (running) return running;
  const firing = new Set();
  let timer, stopped = false, nextSlot = 0;
  const wake = () => {
    clearTimeout(timer);
    if (stopped) return;
    let at = Infinity;
    for (const e of records.values()) if (e.reason && !firing.has(e)) at = Math.min(at, e.fireAt, e.expires);
    if (at === Infinity) return;
    timer = setTimeout(tick, Math.min(300_000, Math.max(0, Math.max(at, nextSlot) - Date.now())));
    timer.unref?.();
  };
  const retry = (e, offline, capacity = false) => {
    if (!current(e)) return;
    if (!offline && !capacity && (e.tries || 0) >= 6) return drop(e);
    if (offline) e.misses = (e.misses || 0) + 1;
    else if (!capacity) e.tries = (e.tries || 0) + 1;
    e.fireAt = Date.now() + (offline ? Math.min(120_000, 15_000 * 2 ** e.misses) : 10_000);
    put(e);
  };
  async function tick() {
    const now = Date.now();
    const due = [...records.values()].filter(e => e.reason && !firing.has(e) && Math.min(e.fireAt, e.expires) <= now)
      .sort((a, b) => a.fireAt - b.fireAt)[0];
    if (!due) return wake();
    if (now >= due.expires) return drop(due);
    firing.add(due);
    nextSlot = now + 2000;
    wake();
    try {
      if (await resume(due, { resolve, run, probe }) === 'offline') retry(due, true);
    } catch (err) {
      if (err?.code === 'per-key' || !err?.status) retry(due, false, err?.code === 'per-key');
      else drop(due);
      if (current(due) && !err?.status) warn(err);
    } finally {
      firing.delete(due);
      wake();
    }
  }

  function load() {
    const now = Date.now();
    const rows = openStore(path.join(registryDir(), 'recovery.json'), {
      wake, abandoned: e => releaseReport(e, resolve),
    });
    for (const row of rows) {
      if (!row?.sessionId || !row.turnId || !row.nativeId || !row.options || !row.lane || row.card || row.childCard) continue;
      if (!row.reason && !(row.at > now - MAX_AGE)) continue;
      const e = row.reason ? row : schedule(row, 'restart', now);
      if (!e || !Object.hasOwn(SETTINGS, e.reason) || !(e.expires > now) || !Number.isFinite(e.fireAt)) continue;
      const ctx = resolve(e);
      if (!ctx || !isEnabled(ctx, e.reason)) continue;
      // 发送后尚未拿到 turn/start 就重启，接下来会再次核实原生最后一轮，绝不能直接重发。
      if (e.attempts?.[e.reason] >= e.attempt) {
        const next = schedule(e, e.reason, now, e.reset);
        if (!next) continue;
        Object.assign(e, next);
      }
      delete e.claimed;
      e.fireAt = Math.max(now + 5000, e.fireAt);
      records.set(e.sessionId, e);
    }
    if (rows.length) flush();
  }

  const off = onLimitsChange(id => {
    for (const e of records.values()) {
      if (e.reason !== 'limit' || firing.has(e)) continue;
      const ctx = resolve(e);
      if (!ctx) { drop(e); continue; }
      const next = limitChanged(ctx, e, id);
      if (!next) continue;
      e.reset = next;
      e.fireAt = next + 5000;
      e.expires = e.fireAt + 6 * 3600_000;
      put(e);
    }
  });
  // 同一时钟为长轮保活，关闭浏览器或长时间等待一个命令都不会丢失恢复资格。
  const beat = setInterval(() => {
    for (const e of records.values()) if (!e.reason) {
      const gen = findGenBySession(codexGenKey(e.key), e.sessionId);
      gen?.recovery?.snapshot();
    }
  }, 60_000);
  beat.unref?.();
  load();
  running = {
    tick,
    close() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(beat);
      off();
      closeStore();
      running = null;
    },
  };
  return running;
}

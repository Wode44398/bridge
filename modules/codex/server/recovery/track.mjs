// 从 Codex 确认 turn/start 起才有可接续的原生上下文。排队认领的轮还要等到 userMessage，以排除目标、压缩和审查。
import { laneKey } from '@bridge/core/runtime/principal.mjs';
import { pendingFor } from '@bridge/core/runtime/questions.mjs';
import { turnFamilyOf } from '@bridge/core/runtime/session-family.mjs';
import { checkpointTurn, readThreadMeta } from '../codex-history.mjs';
import { ownsThread } from '../ownership.mjs';
import { agentsPending, cancelRecovery, current, drop, flush, isEnabled, put, tracking } from './state.mjs';
import { interruptedBy, schedule } from './policy.mjs';
import { limitTime } from './windows.mjs';

// 手动继续或另发消息在选号前就占先，等待中的旧请求即使已经完成探测也不能再开一轮。
export function onIncoming(ctx, sessionId, prior) {
  if (sessionId && !prior) cancelRecovery(ctx, sessionId);
}

// 明确选档的轮沿用当时的选择。原来依赖默认值的字段若变过，原授权就不能沿用。
export function usedDefaults(o, relay, effective) {
  if (o.recovery) return o.recovery.defaults;
  if (relay || (o.codexApproval && o.codexSandbox)) return null;
  return {
    ...(!o.codexApproval ? { approvalPolicy: effective.approvalPolicy } : {}),
    ...(!o.codexSandbox ? { sandbox: effective.sandbox } : {}),
  };
}

// 载入线程可能很慢，必须在真正向原生进程提交之前再检查一次。换号、答复提问等后续段已经接手。
export function guardPreparation(thread, gen, o, server) {
  if (!o.recovery || gen.turnId) return;
  const previous = thread.beforeTurn;
  thread.beforeTurn = async () => {
    await previous?.();
    if (gen.abort.signal.aborted) return;
    if (!await o.recheck(server, gen.accountId)) gen.abort.abort();
  };
}

function optionsFor(gen, meta) {
  return {
    codexModel: meta.model, codexEffort: meta.effort, codexUltra: meta.ultra, codexServiceTier: meta.serviceTier,
    codexMode: gen.planMode ? 'plan' : undefined, codexApproval: gen.approvalPolicy, codexSandbox: gen.sandbox,
    vizPlatform: gen.vizPlatform, workflowAccount: gen.workflowAccount,
  };
}

export function watchRecovery(ctx, gen, prior = null, selection = null) {
  if (!tracking() || !ctx?.key) return;
  const cards = new Set();
  let active, streamError, asking = false, queued = null, closed = false;
  const signal = gen.abort.signal;
  const stopped = () => closed || signal.aborted || gen.stopText || gen.goesOn;
  const blocked = () => asking || !!cards.size || agentsPending(ctx, gen.sessionId) || pendingFor(gen.sessionId, ctx.key);
  const snapshot = () => {
    if (!current(active)) return;
    active.at = Date.now();
    active.card = asking || !!cards.size;
    active.family = turnFamilyOf(gen);
    flush();
  };
  const close = () => {
    closed = true;
    drop(active);
    signal.removeEventListener('abort', close);
  };
  const start = () => {
    const sessionId = gen.sessionId, nativeId = gen.turnId;
    if (stopped() || !sessionId || !nativeId || (!selection && !queued) || !ownsThread(ctx, sessionId)) return;
    const turnId = gen.continues || gen.rootTurnId || nativeId;
    const meta = selection ? selection() : readThreadMeta(sessionId, ctx.codexHist) || {};
    active = {
      sessionId, turnId, nativeId, key: ctx.key, lane: laneKey(ctx), projectId: gen.projectId, cwd: gen.cwd,
      accountId: gen.accountId, options: optionsFor(gen, meta), defaults: meta.defaults, attempts: prior?.attempts || {}, at: Date.now(),
      family: turnFamilyOf(gen), card: asking || !!cards.size, childCard: agentsPending(ctx, sessionId), relay: meta.relayPermission || null,
    };
    if (isEnabled(ctx, 'restart') && checkpointTurn(sessionId, ctx.codexHist, {
      turnId, text: gen.userText, attachments: queued?.attachments || meta.userAttachments,
    })) put(active);
    else drop(prior, { taken: true });
  };
  if (!prior) cancelRecovery(ctx, gen.sessionId);
  signal.addEventListener('abort', close, { once: true });
  gen.recovery = {
    close, snapshot,
    event(ev) {
      if (stopped()) return;
      switch (ev.type) {
        case 'queued-user': queued = ev; start(); break;
        case 'turn': if (ev.turnId) { streamError = null; asking = false; start(); } break;
      }
    },
    card(qid, open) {
      if (stopped()) return;
      if (open) cards.add(qid); else cards.delete(qid);
      snapshot();
    },
    // 提问通知与真正弹卡之间也可能断电，不能把未回答的问题当成已同意。
    asking() { asking = true; snapshot(); },
    streamFailed(error) { streamError = error; },
    finish(r, lastQueued) {
      if (!active || stopped() || blocked()) return close();
      const reason = interruptedBy(r, streamError);
      if (!reason || !isEnabled(ctx, reason)) return close();
      const id = lastQueued?.turnId;
      if (id) Object.assign(active, { turnId: id, nativeId: id });
      const until = reason === 'limit' ? limitTime(ctx, active, r.limit) : 0;
      const waiting = schedule({ ...active, at: Date.now(), family: turnFamilyOf(gen) }, reason, Date.now(), until);
      if (!waiting) return close();
      // 先换台账再收旧轮。此刻进程退出，重启后也会按原来的等待原因和时刻接上。
      put(waiting);
      gen.recovering = true;
      close();
    },
  };
}

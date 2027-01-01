import { t } from '../../i18n.js';
import { agentName } from '../thread/words.js';
import { agentActive, agentAlias, stepText } from './view.js';

export const BATCH_SIZE = 64;
export const PAGE_SIZE = 32;
export const states = ['running', 'waiting', 'error', 'stopped', 'unknown', 'done'];
export function statusLabel(key) {
  switch (key) {
    case 'running': return t('运行中');
    case 'waiting': return t('等待');
    case 'error': return t('失败');
    case 'stopped': return t('已中断');
    case 'unknown': return t('状态未知');
    case 'done': return t('已完成');
    default: return t('全部');
  }
}
export const statusOf = (a) => states.includes(a.status) ? a.status : 'unknown';
export function tally(list) {
  const result = { all: list.length, running: 0, waiting: 0, done: 0, stopped: 0, error: 0, unknown: 0 };
  for (const a of list) result[statusOf(a)]++;
  return result;
}

// 同一子线程可以跨轮使用，保留卡片内的派出顺序，状态和型号跟随名册。
export function bindAgents(refs, index) {
  return refs.map((ref, i) => {
    const a = index?.get(ref.id);
    return { ...ref, ...a, path: a?.path || ref.path || '', no: i + 1, batch: Math.floor(i / BATCH_SIZE) + 1 };
  });
}

export function batchLabel(batch, total) {
  const start = (batch - 1) * BATCH_SIZE + 1;
  const end = Math.min(total, batch * BATCH_SIZE);
  return t('第 {n} 批', { n: batch }) + ' · ' + start + '–' + end;
}

export function filterAgents(list, query, batch, model) {
  const q = query.trim().toLowerCase();
  const numeric = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
  return list.filter((a) => {
    if ((batch && batch !== a.batch) || (model && a.model !== model)) return false;
    if (!q) return true;
    if (numeric !== null) return a.no === numeric;
    return [a.id, a.path, agentName(a), agentAlias(a), a.model, a.effort, ...(a.step ? stepText(a.step) : [])]
      .join(' ').toLowerCase().includes(q);
  });
}

// 使用相邻名册快照之间的真实输出增量。首次看到的累计值不能算成这几秒的速度。
export function sampleUsage(previous, rows, now) {
  const index = new Map();
  const elapsed = now - (previous?.at || 0);
  for (const a of rows) {
    const prev = previous?.index?.get(a.id);
    if (elapsed > 0 && elapsed <= 15000 && Number.isFinite(prev?.outputTokens) && Number.isFinite(a.outputTokens)) {
      a.outputRate = Math.max(0, a.outputTokens - prev.outputTokens) * 1000 / elapsed;
    }
    index.set(a.id, a);
  }
  return { index, at: now };
}

export function measuredRate(list) {
  let sum = 0, seen = false;
  for (const a of list) if (Number.isFinite(a.outputRate)) { sum += a.outputRate; seen = true; }
  return seen ? sum : null;
}

export function workerMode(a, effortLabel) {
  const label = v => ({ fast: 'Fast', ultrafast: 'Ultrafast', standard: 'Standard' })[v] || '';
  const speed = a.requestedSpeed && a.speed && a.requestedSpeed !== a.speed
    ? label(a.requestedSpeed) + ' → ' + label(a.speed) : label(a.speed);
  return [a.effort ? effortLabel(a.effort) : '', a.ultra && 'Ultra', speed].filter(Boolean).join(' · ');
}

export function asWorkflow(list, key, rate = null, effortLabel = v => v) {
  const progress = [];
  let first = Infinity, last = 0, active = false, known = true;
  for (const a of list) {
    const phaseIndex = a.batch - 1;
    if ((a.no - 1) % BATCH_SIZE === 0) {
      progress.push({ type: 'workflow_phase', index: phaseIndex, title: batchLabel(a.batch, list.length) });
    }
    const status = statusOf(a);
    // 未同步和已中断不能计作完成或失败；列表和批次表另保留精确状态。
    const state = status === 'running' ? 'progress' : status === 'done' ? 'done' : status === 'error' ? 'error' : 'start';
    const start = a.createdAt || a.startedAt;
    if (start) first = Math.min(first, start);
    if (a.updatedAt) last = Math.max(last, a.updatedAt);
    if (agentActive(a)) active = true;
    if (status === 'unknown') known = false;
    progress.push({
      type: 'workflow_agent', phaseIndex, index: a.no - 1, agentId: a.id,
      label: a.no + ' · ' + agentName(a), model: a.model || '', effort: a.effort || a.speed || '', effortLabel: workerMode(a, effortLabel),
      state, codexStatus: status, tokens: a.tokens,
      startedAt: a.startedAt || start || undefined,
      durationMs: !agentActive(a) && start && a.updatedAt > start ? a.updatedAt - start : undefined,
    });
  }
  const status = active ? 'running' : 'completed';
  return { id: key, name: 'Workflow', status, task: {
    name: list.length === 1 ? agentName(list[0]) : t('子智能体协作'),
    taskType: 'workflow', phasesMeta: [], progress, status, unknown: !known,
    startedAt: Number.isFinite(first) ? first : 0,
    endedAt: !active && known ? last : 0,
    rate: active ? rate : null,
  } };
}

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { runExtAgent } from './run.mjs';

const jobs = new WeakMap();
const MAX_TASKS = 256;
const MAX_INPUT = 200_000;

export function expandBatch(args) {
  const { tasks, count, message = '', background, ...defaults } = args;
  if (tasks && count != null) throw new Error('tasks 与 count 只能指定一项。');
  const size = tasks ? tasks.length : (count ?? 1);
  if (!Number.isInteger(size) || size < 1 || size > MAX_TASKS) throw new Error('单批应为 1 至 256 项。');
  if (JSON.stringify(args).length > MAX_INPUT) throw new Error('批量指令过长，请提取公共说明或分批提交。');
  const ids = new Set();
  const result = [];
  let length = 0;
  for (let i = 0; i < size; i++) {
    const item = tasks?.[i] || {};
    const fill = s => String(s || '').replaceAll('{i}', String(i + 1)).replaceAll('{count}', String(size));
    const body = [fill(message), fill(item.message)].filter(Boolean).join('\n\n').trim();
    if (!body) throw new Error('第 ' + (i + 1) + ' 项缺少任务说明。');
    if ((length += body.length) > 4_000_000) throw new Error('批量指令展开后过长，请分批提交。');
    if (item.agent_id && ids.has(item.agent_id)) throw new Error('一批内不能重复续跑同一线程。');
    if (item.agent_id) ids.add(item.agent_id);
    const task_name = fill(item.task_name || defaults.task_name || 'task_{i}');
    result.push({ ...defaults, ...item, task_name, message: body });
  }
  return result;
}

function report(job) {
  const budget = Math.floor(175000 / job.size);
  const records = job.results.map((row, i) => {
    const body = row ? row.text : '进行中';
    return '#' + (i + 1) + ' ' + (body.length > budget ? body.slice(0, budget) + '…（全文见子任务记录）' : body);
  });
  return { text: `batch_id=${job.id} finished=${job.finished}/${job.size} failed=${job.failed}\n` + records.join('\n\n'), isError: job.failed === job.size };
}

export async function runBatch(ctx, gen, args, { callId, turnOver, signal }) {
  if (gen.workerParent && args.background) throw new Error('Ultra 下级任务须在本轮内完成。');
  const tasks = expandBatch(args);
  const job = { id: randomUUID(), size: tasks.length, results: Array(tasks.length).fill(null), finished: 0, failed: 0 };
  let pending = jobs.get(gen);
  if (!pending) jobs.set(gen, pending = new Map());
  if (pending.size >= 16) throw new Error('请先通过 wait_batch 收取已有批次。');
  if (args.background) pending.set(job.id, job);
  const signals = [turnOver, !args.background && signal].filter(Boolean);
  job.done = Promise.all(tasks.map(async (item, i) => {
    let row;
    try {
      row = await runExtAgent(ctx, gen, item, { callId, signals, index: i });
    } catch (e) {
      row = { isError: true, text: '未完成：' + (e.message || '任务已停止') };
    }
    if (row.isError) job.failed++;
    job.results[i] = { text: row.text.slice(0, Math.floor(175000 / job.size) + 1) };
    job.finished++;
  }));
  if (args.background) return { text: `batch_id=${job.id} accepted=${job.size}。本轮结束前请用 wait_batch 收取结果，否则未完成项会随主轮停止。` };
  await job.done;
  return report(job);
}

export async function waitBatch(gen, { batch_id, timeout_ms }, signal) {
  const pending = jobs.get(gen), job = pending?.get(batch_id);
  if (!job) throw new Error('当前轮次没有这个待收取的批次。');
  const cancel = new AbortController();
  try {
    if (timeout_ms != null) await Promise.race([job.done, delay(timeout_ms, null, { signal: AbortSignal.any([signal, cancel.signal].filter(Boolean)) })]);
    else await job.done;
  } finally { cancel.abort(); }
  if (job.finished === job.size) pending.delete(batch_id);
  return report(job);
}

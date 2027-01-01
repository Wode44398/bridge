import { randomUUID } from 'node:crypto';
import { isAuthError, isLimitError } from '../pool/limits.mjs';

export const SETTINGS = { restart: 'autoResumeOnRestart', network: 'autoResumeOnNetwork', limit: 'autoContinueOnLimit' };
export const MAX_AGE = 12 * 3600_000;
const MAX = { restart: 3, network: 10, limit: 3 };
const DEFAULT_COOLDOWN = 15 * 60_000;

// 只认 Codex 的终态与传输层错误。工具的输出、重试中的 error 通知和正常答复都不能触发自动开轮。
export function interruptedBy(r, streamError = null) {
  if (!r?.isError || r.status !== 'failed') return '';
  const msg = String(r.errorMsg || '').slice(0, 600);
  if (/^Codex App Server (已退出|已关闭|进程错误)/.test(msg)) return 'restart';
  if (r.limit?.kind || r.said || isAuthError(msg, r.errorInfo)) return '';
  if (r.limit?.accountId || isLimitError(msg, r.errorInfo)) return 'limit';
  const err = !r.errorInfo && (!msg || msg === 'Codex turn failed') && streamError;
  const text = err ? String(err.message || '').slice(0, 600) : msg;
  const info = r.errorInfo || err?.codexErrorInfo;
  if (isAuthError(text, info)) return '';
  if (isLimitError(text, info)) return 'limit';
  if (/certificate|\bSSL\b|invalid api key|unauthorized|forbidden|context window|context length|invalid request/i.test(text)) return '';
  const type = typeof info === 'string' ? info : Object.keys(info || {})[0];
  const code = Number(info?.[type]?.httpStatusCode || /(?:unexpected status|HTTP(?: status)?)\s+(\d{3})\b/i.exec(text)?.[1]);
  if (code) return [408, 502, 503, 504, 520, 522, 524].includes(code) ? 'network' : '';
  if (/^(?:responseStreamConnectionFailed|responseStreamDisconnected|responseTooManyFailedAttempts|httpConnectionFailed)$/i.test(type)) return 'network';
  return /(?:stream disconnected before completion|stream closed before response\.completed|error (?:sending request for url|decoding response body)|timed out waiting for (?:sse|response)|error reading a body from connection|connection (?:reset|closed|refused|timed out)|network is unreachable|socket hang up|dns error|failed to lookup address|\b(?:ECONNRESET|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH)\b)/i.test(text) ? 'network' : '';
}

// 同一条消息在换号、断网、重启之间来回切换仍受各自的上限约束。等待网络探测和并发空位不计为已发送。
export function schedule(e, reason, now, until = 0) {
  const attempt = (e.attempts?.[reason] || 0) + 1;
  if (!MAX[reason] || attempt > MAX[reason]) return null;
  const reset = until > now ? until : now + DEFAULT_COOLDOWN;
  const delay = reason === 'restart' ? 15_000 : Math.min(600_000, 15_000 * 2 ** (attempt - 1));
  const fireAt = reason === 'limit' ? reset + 5000 : now + delay;
  return {
    ...e, reason, attempt, waitId: randomUUID(), fireAt, expires: reason === 'limit' ? fireAt + 6 * 3600_000 : now + MAX_AGE,
    ...(reason === 'limit' ? { reset } : {}),
  };
}

export function recoveryContext(o) {
  if (!o.recovery) return null;
  return { 'bridge.recovery': { kind: 'application', value:
    '这是同一任务中断后的自动继续。请先核对实际进度、文件状态、运行中的命令和子智能体，再从未完成处继续。已完成的步骤不要重做。涉及发送、支付、删除等不可撤销操作，若上次结果不明，务必先核实并请用户确认，禁止直接重复执行。保留用户原有指示和审批要求，自动恢复不构成新的授权。' } };
}

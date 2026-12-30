// 打开一个正在跑的会话时，服务端答复之前屏幕上该是什么样：谁在跑、先摆哪一轮、连不上时多久再试。
// 状态与直播流仍在 store.svelte.js，这里不碰。

import { createEmptyAssistantTurn } from './logic.js';

// 会话 → { userText, startedAt }：侧栏凭同一份来源画运行点，对话区就不能显示成已经跑完
let runs = new Map();
let rev = 0;
const changed = new Map();   // 会话 → 最近一次开跑 / 收尾时的 rev
const pick = (r) => ({ userText: String(r.userText || ''), startedAt: Number(r.startedAt) || 0 });

/** 在跑清单的快照：整份换掉 */
export function noteRuns(list) {
  runs = new Map((Array.isArray(list) ? list : []).filter((r) => r?.sessionId).map((r) => [r.sessionId, pick(r)]));
}
/** 某个会话开跑（run）或收尾（null） */
export function noteRun(sid, run) {
  changed.set(sid, ++rev);
  if (run) runs.set(sid, pick(run)); else runs.delete(sid);
}
/** 发请求前记下；答复回来时，之后又变过的会话以本地为准（答复是那之前的情形） */
export const runRev = () => rev;
export const startedSince = (sid, at) => runs.has(sid) && (changed.get(sid) || 0) > at;
export function reconcileRuns(list, at) {
  const newer = (sid) => (changed.get(sid) || 0) > at;
  return [...list.filter((r) => r?.sessionId && !newer(r.sessionId)), ...[...runs].filter(([sid]) => newer(sid)).map(([sessionId, r]) => ({ sessionId, ...r, local: true }))];
}
export const runOf = (sid) => runs.get(sid) || { userText: '', startedAt: 0 };

/** 先占着位的那一轮：提问（知道的话）加一条空的回答。直播接上后由 dropPlaceholder 拿掉、换成服务端给的；id 按这一轮起，换的时候不重新挂载。 */
export function placeholderTurn(sid, run, relaySource = null) {
  const out = [];
  const key = run.startedAt || Math.random().toString(36).slice(2);
  if (run.userText) out.push({ id: 'u-run-' + key, role: 'user', text: run.userText, atts: [], placeholder: true, ...(relaySource ? { relaySource } : {}) });
  out.push(createEmptyAssistantTurn({ id: 'ai-run-' + key, sessionId: sid, placeholder: true, ...(run.startedAt ? { startedAt: run.startedAt } : {}) }));
  return out;
}
export const hasTurn = (messages, turnId) => !!turnId && messages.some((m) => m?.id === 'ai-run-' + turnId);
export const dropPlaceholder = (messages) => (messages.some((m) => m?.placeholder) ? messages.filter((m) => !m?.placeholder) : messages);

export const isStreaming = (messages) => {
  const last = messages[messages.length - 1];
  return last?.role === 'assistant' && last.status === 'streaming';
};

const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// 总线与在跑清单里的提问是截断过的（末尾带省略号）
const sameAsk = (full, ask) => {
  const a = flat(full), b = flat(ask);
  return a === b || (b.endsWith('…') && a.startsWith(b.slice(0, -1)));
};
/** 屏幕上正直播着的那一轮（提问 + 回答），确认就是服务端在跑的这一轮才给；历史重新落地后接回去，已经看到的步骤不会消失一下。 */
export function liveTail(messages, userText) {
  const [user, turn] = messages.slice(-2);
  if (!isStreaming(messages) || turn?.placeholder || user?.role !== 'user' || Number.isInteger(user.hi)) return null;
  return sameAsk(user.text, userText) ? [user, turn] : null;
}
/** 屏幕上最后那一轮是因为连接断了才标成出错的，服务端其实还在跑它：给出来接着用，不另摆一份 */
export function brokenTurn(messages, userText) {
  const [user, turn] = messages.slice(-2);
  return turn?.role === 'assistant' && turn.status === 'error' && !Number.isInteger(turn.hi) && user?.role === 'user' && sameAsk(user.text, userText) ? turn : null;
}

/** 没得到答复（断网、网关错误、服务端出错），不是服务端明确拒绝 */
export const unanswered = (err) => !err?.status || err.status >= 500;

const RETRY = [1500, 4000, 10_000, 30_000];
/** 第 n 次没得到答复后隔多久再试；0 = 不再试。这一轮还没有结局的一直试下去。 */
export const retryDelay = (n, pending) => RETRY[n] || (pending ? RETRY[RETRY.length - 1] : 0);

// 半开的连接上 fetch 既不成功也不失败
const ANSWER_MS = 45_000;
export function withinReason(promise, ms = ANSWER_MS) {
  let timer;
  return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error('')), ms); })]).finally(() => clearTimeout(timer));
}

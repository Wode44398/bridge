import { untrack } from 'svelte';
import { busConnected, busOn } from '../../bus.js';
import { t } from '../../i18n.js';
import { codexApi } from '../api.js';
import { errText } from '../store/sessions.svelte.js';
import { requestSource, visibleRequest } from './requests.js';
import { loadRoster } from './roster.svelte.js';

const cards = $state({ pending: [], selected: '' });
export const askFor = thread => visibleRequest(thread, cards.pending, cards.selected);
export const pendingFor = (sid, id) => cards.pending.find(a => a.sessionId === sid && a.codex.threadId === id);
export const selectRequest = qid => { cards.selected = qid; };

// 总线只提示变化。审批不等名册逐条查历史，也不受父轮是否还在推流影响。
let subscription;
export function followAgentRequests(getSid) {
  $effect(() => {
    const sid = getSid();
    cards.pending = [];
    cards.selected = '';
    if (!sid) return;
    const source = requestSource(sid, codexApi.agentPending, pending => {
      // 同一 qid 的卡面不会变化。复用它以免轮询重置按键保护时间、取消按下中的选项。
      const old = new Map(cards.pending.map(a => [a.qid, a]));
      cards.pending = pending.map(a => old.get(a.qid) || a);
      if (!pending.some(a => a.qid === cards.selected)) cards.selected = '';
    });
    subscription = source;
    const off = busOn(ev => {
      if (ev?.type === 'hello' || (ev?.type === 'question' && ev.sessionId === sid)) source.refresh();
    }, { replay: false });
    const visible = () => { if (!document.hidden) source.refresh(); };
    document.addEventListener('visibilitychange', visible);
    const timer = setInterval(() => {
      if (!document.hidden && (source.retry || !busConnected() || cards.pending.length)) source.refresh(false);
    }, 10000);
    untrack(source.refresh);
    return () => {
      source.close();
      if (subscription === source) subscription = null;
      off();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  });
}

export async function answerChild(ask, payload) {
  const source = subscription;
  if (!ask?.child || !source || source.sid !== ask.sessionId || !cards.pending.some(a => a.qid === ask.qid)) return '';
  try {
    await codexApi.answer(ask.qid, payload);
  } catch (e) {
    if (e?.status !== 404) return errText(e, t('发送失败，请重试'));
  }
  if (subscription === source) {
    cards.pending = cards.pending.filter(a => a.qid !== ask.qid);
    source.refresh();
    loadRoster(source.sid);
  }
  return '';
}

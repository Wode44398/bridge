import { SvelteMap } from 'svelte/reactivity';
import { t } from '../../i18n.js';
import { uiConfirm } from '../../dialogs.js';
import { showToast } from '../../toast.svelte.js';
import { codexApi } from '../api.js';
import { codex } from '../store/state.svelte.js';
import { PERMS, permOf } from '../store/catalog.svelte.js';
import { errText } from '../store/sessions.svelte.js';
import { requestSync } from '../store/sync.js';
import { agentName } from '../thread/words.js';
import { loadRoster, rosterOf } from './roster.svelte.js';
import { resumePlan, stillCurrent } from './control.js';

// 同一个子线程可能同时出现在多轮卡片和工作区。单停按子线程锁定，续跑会发起新的主轮。
const pending = new SvelteMap();
const keyOf = (sid, stop) => stop ? sid + '/' + stop.id : sid;
export const submitting = (sid, stop) => pending.get(keyOf(sid, stop));
export const parentBusy = sid => !!(codex.threads[sid]?.running || codex.liveRuns[sid]);
const changed = () => t('任务状态已变更，请重新确认');

export async function controlAgents(sid, stop, list) {
  if (!sid || sid !== codex.sessionId || submitting(sid, stop)) return;
  const { agents, targets } = stop ? { targets: [stop] } : resumePlan(list);
  if (!targets.length || (!stop && parentBusy(sid))) return;
  const key = keyOf(sid, stop);
  const name = a => a.path || agentName(a);
  const title = stop ? t('停止子智能体「{name}」？', { name: name(stop) })
    : targets.length === 1 ? t('从断点继续「{name}」？', { name: name(targets[0]) })
      : t('从断点继续 {n} 项任务？', { n: targets.length });
  pending.set(key, new Set(targets.map(a => a.id)));
  let refresh = false;
  try {
    const ok = await uiConfirm(title, {
      detail: stop ? t('仅中断此子智能体的当前任务。') : t('主对话将继续选定的未完成任务，保留已完成的结果。'),
      okLabel: stop ? t('停止') : t('从断点继续'), danger: !!stop,
    });
    if (!ok || sid !== codex.sessionId) return;
    refresh = true;
    if (!stillCurrent(rosterOf(sid).index, targets, stop) || (!stop && parentBusy(sid))) {
      showToast(changed(), 'warn');
      return;
    }
    if (stop) {
      await codexApi.stopAgent(sid, stop.id, stop.turnId);
      showToast(t('已请求停止「{name}」', { name: agentName(stop) }));
    } else {
      const perm = PERMS[permOf()] || PERMS.auto;
      const result = await codexApi.resumeAgents(sid, agents, {
        codexApproval: perm.approval, codexSandbox: perm.sandbox, ...(codex.plan ? { codexMode: 'plan' } : {}),
      });
      requestSync(0);
      const count = result.resumed?.length || 0;
      if (count) showToast(t('已请求继续 {n} 项任务', { n: count }));
      else showToast(changed(), 'warn');
    }
  } catch (e) {
    const code = e?.body?.code;
    if (code === 'workflow-busy') requestSync(0);
    showToast(code === 'workflow-changed' || code === 'agent-changed' ? changed() : errText(e), 'warn');
  } finally {
    if (refresh) await loadRoster(sid);
    pending.delete(key);
  }
}

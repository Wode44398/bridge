// 上下文占用与自动压缩点（托盘的环、用量卡）。
//   新对话还没发第一条消息时，按眼下的项目、型号与提示词预设取预计占用（POST /api/codex/draft-context）；
//   压缩点是全局一项设置（settings.behavior.compactFrac，占整个窗口的比例，null = 默认，也是最大值），只有管理员能调。
import { ui } from '../state.svelte.js';
import { showToast } from '../toast.svelte.js';
import { t, tr } from '../i18n.js';
import { createDraftContext } from '../draftContext.svelte.js';
import { codexApi } from './api.js';
import { codex, current } from './store/state.svelte.js';
import { codexPresets } from './promptPresets.svelte.js';
import { cxPop } from './ui.svelte.js';
import { adoptCodexSettings, cx } from './settings.svelte.js';
import { cacheStage } from './context-usage.js';

/** 自动压缩点：frac 存着的比例，can 能不能调 */
export const compactPref = $state({ frac: null, can: false });
function adopt(r) { compactPref.frac = r?.compactFrac ?? null; compactPref.can = r?.canTune === true; }

const draft = createDraftContext({
  params: () => (codex.sessionId || ui.offline ? null
    : { projectId: codex.projectId || undefined, codexModel: codex.model || undefined, codexPromptPreset: codexPresets.draftPreset() || undefined,
      peek: cxPop.id !== 'usage' || undefined }),   // 卡没打开时只画托盘的环，要个大概就行；打开才去量全文
  load: async (p) => {
    const r = await codexApi.draftContext(p);
    adopt(r);
    const c = r?.context;
    return { data: c ? { ...c, pct: c.total ? Math.min(100, c.used / c.total * 100) : 0, draft: true } : null, pending: r?.pending };
  },
});
export const refreshDraftContext = (force = false) => draft.refresh(force);
export const draftContext = () => draft.data;

/** 眼前这条对话的占用 { used, total, pct, draft?, compactAt? } | null；还没发消息的是预计值 */
export const shownContext = () => current().ctx || (codex.sessionId ? null : draft.data);

// 只有主动打开用量卡才取预览。切换会话后，旧请求即使晚到也不能把上一条的分类画过来。
const live = createDraftContext({
  params: () => (cxPop.id === 'usage' && codex.sessionId && !ui.offline
    ? { sessionId: codex.sessionId, breakdown: true, codexModel: current().last?.model || codex.model || undefined } : null),
  load: async p => {
    const r = await codexApi.draftContext(p);
    if (p.sessionId === codex.sessionId) adopt(r);
    return { data: { id: p.sessionId, preview: r?.context }, pending: r?.pending };
  },
});
export const loadCompactPref = () => live.refresh();
export const sessionPreview = () => live.data?.id === codex.sessionId ? live.data.preview : null;

export function cacheClock() {
  let now = $state(Date.now());
  $effect(() => {
    const c = current().ctx;
    if (!c?.updatedAt || current().running) return;
    now = Date.now();
    const timer = setInterval(() => { now = Date.now(); }, 30_000);
    return () => clearInterval(timer);
  });
  return () => {
    const th = current();
    // 号池快照会收到其他设备的设置变更，设置页里上次打开时读到的值可能已经过时。
    const prefs = codex.pool?.settings ? codex.pool.settings.behavior : (cx.loaded && cx.settings?.behavior);
    const stage = cacheStage(th.ctx, prefs, th.running || th.ask || codex.liveRuns[th.id], now);
    if (!stage) return null;
    const text = stage.minutes ? t('缓存预计将在 {n} 分钟内过期', { n: stage.minutes }) : t('缓存可能已过期');
    return { ...stage, text };
  };
}
export async function saveCompactPref(frac) {
  const old = compactPref.frac;
  compactPref.frac = frac;
  try { adoptCodexSettings(await codexApi.saveSettings({ behavior: { compactFrac: frac } })); }
  catch (e) { compactPref.frac = old; showToast(tr(e?.body?.error || e?.message) || t('保存失败'), 'err'); }
}

// Codex 只用窗口的 95%，默认在窗口的 90% 处压缩：占「共多少」的 90/95。新对话由服务端直接给准数
const LINE = 90 / 95;
/** 压缩点滑块按哪个窗口、哪个默认点算（lib/compactPoint.js） */
export const compactBasisOf = (ctx) => (ctx?.total ? { max: ctx.total, at: ctx.compactAt || Math.round(ctx.total * LINE), on: true } : null);

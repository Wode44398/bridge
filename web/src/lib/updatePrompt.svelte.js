// 安卓 App 的更新提示：什么时候去问有没有新版，以及 App 内那张更新卡的状态（components/UpdateCard.svelte 渲染）。
// App 在后台时的系统通知由安卓原生在下载完成时发（UpdateNotify.java）：页面退到后台会被冻住，这里发不出来。
import { busOn } from './bus.js';
import { autoCheckUpdate, installPending, nativeInfo, nativeVersion, platform, startUpdate, updateBlocked, updateState } from './appUpdate.js';
import { updateInfo } from './updateStore.svelte.js';
import { openSettings } from './settingsNav.svelte.js';
import { IS_SOLO } from './solo.js';
import { dayOf, helloWantsCheck, nextPhase, shouldOffer, visibleWantsCheck } from './updatePromptCore.js';

const LATER_KEY = 'bridge-update-later';
const later = () => { try { return localStorage.getItem(LATER_KEY) || ''; } catch { return ''; } };

export const updateCard = $state({
  open: false, code: 0, name: '',
  phase: /** @type {'downloading' | 'ready' | 'failed'} */ ('downloading'), pct: 0, misses: 0,
  wanted: false,   // 没下完就点了「立即更新」：下完接着安装
});

let timer = null;
function tick() {
  if (!updateCard.open) { clearInterval(timer); timer = null; return; }
  Object.assign(updateCard, nextPhase(updateCard, updateState(), updateCard.code));
  if (updateCard.phase === 'ready' && updateCard.wanted && !document.hidden) { updateCard.wanted = false; installPending(); }
  if (updateCard.phase !== 'failed') return;
  updateCard.wanted = false;
  // 装的时候因签名 / 包名不同被拒：重试只会再被拒一次。原因由 App 当场提示，设置里也写着
  if (updateBlocked()?.code === updateCard.code) updateCard.open = false;
}
const watch = () => { clearInterval(timer); timer = setInterval(tick, 1000); tick(); };

function offer(latest) {
  if (IS_SOLO) return;   // 分屏格是 iframe，原生桥在里面也有：只由主页面弹
  if (!shouldOffer(latest, { mine: nativeVersion(), later: later(), now: Date.now() })) return;
  if (updateCard.open && updateCard.code === latest.code) return;
  Object.assign(updateCard, { open: true, code: latest.code, name: latest.name || String(latest.code), phase: 'downloading', pct: 0, misses: 0, wanted: false });
  watch();
}

export function updateNow() {
  if (updateCard.phase === 'ready') { installPending(); return; }
  updateCard.wanted = true;
  if (updateCard.phase !== 'failed') return;
  // 设置页可能已经查到了更新的一版：卡片跟着换，否则按旧版号永远等不到它下完
  const v = updateInfo.latest || {};
  Object.assign(updateCard, { code: v.code || updateCard.code, name: v.name || updateCard.name, phase: 'downloading', pct: 0, misses: 0 });
  startUpdate(v).catch(() => {});
  watch();
}
export function updateLater() {
  const day = dayOf(Date.now());
  try { localStorage.setItem(LATER_KEY, day); } catch {}
  try { window.AndroidStore.set(LATER_KEY, day); } catch {}   // 原生发系统通知前也看它（UpdateNotify.java）
  updateCard.open = false;
}

/** 自动检查：开着「自动检查并下载更新」时查一次，有新版就在后台下载并弹出更新卡 */
export async function checkAndOffer() { const v = await autoCheckUpdate(); offer(v); return v; }

async function onServerVersion(v) {
  // 拿到的可能是换线路之前就发出去的那一次（同时只查一个），没问到这一版就再查一次
  for (let i = 0; i < 2; i++) {
    if (await checkAndOffer() === undefined) continue;   // 没查成：updateInfo.latest 可能是别处写的，不能据此当作问过
    const got = updateInfo.latest;
    if (got?.server?.name !== v) continue;
    // 服务器刚起来、这一版的安装包还没就位时不算问过，下次重连再问
    if (got.available !== false && got.name === v) asked = v;
    return;
  }
}

let inited = false;
let asked = '';   // 重连时已经问过的服务器版本。不用 updateInfo.latest：别处（重启回来、设置页）也会刷新它，但不弹卡
export function initUpdatePrompt() {
  if (inited || IS_SOLO || platform() !== 'android') return;
  inited = true;
  busOn((ev) => {
    if (ev?.type !== 'hello') return;
    const v = ev.serverVersion || '';
    if (!helloWantsCheck(v, { mine: nativeInfo()?.name || '', checked: asked })) return;
    onServerVersion(v);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && visibleWantsCheck(Date.now(), updateInfo.checkedAt)) checkAndOffer();
  });
  // 点更新通知进来：直达更新页（冷启动时原生先记着，页面起来后来取）
  const go = () => { updateCard.open = false; openSettings('device/update'); };
  window.__bridgeOpenUpdate = go;
  try { if (window.AndroidStore?.takeOpenUpdate?.()) setTimeout(go, 400); } catch {}
}

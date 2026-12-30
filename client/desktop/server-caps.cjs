'use strict';

// 所连服务端支持哪些桌面能力（服务端 GET /api/app/caps，见 claude-bridge src/routes/app-update.mjs 的 SERVER_CAPS）。
// 壳连的不一定是同版本的 bridge：旧版 bridge、Muse Bridge 这类只搬了网页的服务端都会连上来。
// 桌面专属的东西（frameless 标题栏、快问浮窗、设备登记）按服务端声明逐项开：
//   · 有 /api/app/caps                → 按它说的（没列出的键一律当没有）；
//   · 没有（404 / 不是 JSON），但有 /api/app/hello → caps 之前的 bridge，桌面能力本来就齐 → 全开；
//   · 两个都没有（Muse 现行版等）       → 纯网页窗口：系统标题栏、不预热快问、不登记设备；
//   · 网络错误 / 超时 / 5xx / 别的 4xx  → 说不准（null）：沿用上次记下的，别因为一次抖动把窗口换来换去。
// 本机服务端（attach / managed）就是本仓库的 bridge，恒为全开、不用问。
// 结果记在 client.json 的 serverCaps[origin]：窗口要不要 frameless 只能在建窗时定，下次启动直接按记下的建。

const KEYS = Object.freeze(['wco', 'quick', 'devices', 'pair', 'clientUpdates', 'addressFollow', 'desktopUi']);
const FULL = Object.freeze(Object.fromEntries(KEYS.map((k) => [k, true])));
const WEB_ONLY = Object.freeze(Object.fromEntries(KEYS.map((k) => [k, false])));
const MAX_REMEMBERED = 8;

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return Object.freeze(Object.fromEntries(KEYS.map((k) => [k, raw[k] === true])));
}

function originKey(origin) {
  try { return new URL(String(origin)).origin.toLowerCase(); } catch { return ''; }
}

// 一个 GET：2xx 给 JSON（解不开 = null），404 给 { notFound }，其余（5xx / 别的 4xx / 网络错误）抛出 = 说不准
async function getJson(fetchImpl, url, timeoutMs) {
  const res = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  if (res.status === 404) return { notFound: true, json: null };
  if (!res.ok) throw new Error('HTTP ' + res.status);
  let json = null;
  try { json = await res.json(); } catch { /* 不是 JSON：多半是网关 / 别的网站回的页面 */ }
  return { notFound: false, json };
}

/**
 * 问一次服务端。回 { caps, distro（发行版 id，只用来显示品牌）, source: 'caps' | 'legacy' | 'none' }；说不准时回 null。
 * fetchImpl 由壳给（公网走 Electron net、局域网走 Node fetch，同 originFetch）。
 */
async function probe(origin, fetchImpl, { timeoutMs = 6000 } = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) return null;
  try {
    const a = await getJson(fetchImpl, base + '/api/app/caps', timeoutMs);
    const caps = a.json && a.json.app === 'bridge' ? normalize(a.json.caps) : null;
    if (caps) {
      const distro = typeof a.json.distro === 'string' ? a.json.distro.slice(0, 32) : '';
      return { caps, distro, source: 'caps' };
    }
    const h = await getJson(fetchImpl, base + '/api/app/hello', timeoutMs);
    const legacy = !!(h.json && typeof h.json.id === 'string' && /^srv_/.test(h.json.id));
    return legacy ? { caps: FULL, distro: '', source: 'legacy' } : { caps: WEB_ONLY, distro: '', source: 'none' };
  } catch {
    return null;
  }
}

function cached(cfg, origin) {
  const e = cfg && cfg.serverCaps && typeof cfg.serverCaps === 'object' ? cfg.serverCaps[originKey(origin)] : null;
  return e ? normalize(e.caps) : null;
}

// 写回 client.json 的那一份：同一地址覆盖，最多记 MAX_REMEMBERED 个（按时间留最近的）
function remember(cfg, origin, result, now = new Date()) {
  const key = originKey(origin);
  const base = cfg && typeof cfg === 'object' ? cfg : {};
  if (!key || !result || !result.caps) return base;
  const map = { ...(base.serverCaps && typeof base.serverCaps === 'object' ? base.serverCaps : {}) };
  map[key] = { caps: { ...result.caps }, distro: result.distro || '', source: result.source || '', at: now.toISOString() };
  const kept = Object.entries(map)
    .sort((x, y) => String(y[1] && y[1].at).localeCompare(String(x[1] && x[1].at)))
    .slice(0, MAX_REMEMBERED);
  return { ...base, serverCaps: Object.fromEntries(kept) };
}

// 这次该按哪份能力：本机服务端全有；远端按记下的，没记过 = null（has() 按全有处理，问到了再说）
function effective(kind, cachedCaps) {
  if (kind === 'attach' || kind === 'managed') return FULL;
  return cachedCaps || null;
}

const has = (caps, key) => (caps ? caps[key] === true : true);

function same(a, b) {
  if (!a || !b) return a === b;
  return KEYS.every((k) => a[k] === b[k]);
}

module.exports = { KEYS, FULL, WEB_ONLY, normalize, originKey, probe, cached, remember, effective, has, same };

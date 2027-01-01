// 停着的号也要看得到额度：额度只能问那个号自己的 app-server（limits.mjs 不为读数起进程），而备用号平时没有进程，
// 读数又只在内存里——bridge 重启后，备用号的用量会一直空着，手动刷新也读不出来。所以由这里替它们起一次、读一次；
// 只为读数起的进程几分钟没人用就停（hosts.mjs probeHost）。读数不落盘：窗口一重置，存下来的数就是错的。

import { LOCAL_ID, activeAccountId, accountIsFrozen, getAccount, listAccounts } from './accounts.mjs';
import { ensureHost, hostStatus, probeHost } from './hosts.mjs';
import { limitsOutdated, readLimits } from './limits.mjs';
import { eligible, loggedIn, smartRouting } from './router.mjs';
import { catalogOutdated, modelsFor } from '../models/catalog.mjs';

const RETRY_MS = 10 * 60_000;   // 自动读没读到的（起不来、登录失效），隔这么久再试，免得每次打开页面都起一遍
const AT_ONCE = 3;              // 号多时别一口气起一排进程
const triedAt = new Map();      // accountId -> 上次替它起进程的时间
const running = new Map();      // accountId -> Promise
const queue = [];
let busy = 0;

const key = (v) => String(v || '').trim().toLowerCase();
/**
 * 本机账号和号池里某个号是同一个 ChatGPT 账号时，界面只列一个，没列出来的那个不用读。
 * 留哪一个要和前端 lib/accountDisplay.js 的 collapseLocalLogin 一致，否则列出来的那个反而没有读数。
 */
function hiddenTwin(list) {
  const local = list.find((a) => a.id === LOCAL_ID);
  if (!local?.chatgptAccountId || !loggedIn(local)) return null;
  const other = list.find((b) => b.kind === 'chatgpt' && b.chatgptAccountId === local.chatgptAccountId && loggedIn(b)
    && (!b.email || !local.email || key(b.email) === key(local.email)));   // 同一个工作区里可以有几个人的号
  if (!other) return null;
  const active = activeAccountId(), off = (a) => !!a.disabled || accountIsFrozen(a);
  const keepLocal = active === LOCAL_ID || (other.id !== active && off(other) && !off(local));
  return keepLocal ? other.id : LOCAL_ID;
}

function wanted(a, { force, now, hidden, catalogs }) {
  if (a.disabled || a.kind === 'apikey' || a.id === hidden || !loggedIn(a)) return false;
  if (hostStatus(a.id).state !== 'stopped') return false;   // 在跑的由 readLimits 直接读；退避中的不催
  if (force) return true;
  // 冻结是让它歇着，不自动起；手动刷新是人要看，照读
  const due = catalogs ? catalogOutdated(a.id, now) : limitsOutdated(a.id, now);
  return !accountIsFrozen(a) && due && now - (triedAt.get(a.id) || 0) >= RETRY_MS;
}

async function slot(fn) {
  if (busy >= AT_ONCE) await new Promise((r) => queue.push(r)); else busy += 1;
  try { return await fn(); }
  finally { const next = queue.shift(); if (next) next(); else busy -= 1; }   // 名额直接交给下一个
}

function wakeOne(id, now, force) {
  triedAt.set(id, now);
  running.set(id, slot(async () => {
    // 排队期间可能被停用、删掉，或者已经有人用起来了
    const a = getAccount(id);
    if (!a || a.disabled || !loggedIn(a) || (!force && accountIsFrozen(a))) return;
    if (hostStatus(id).state === 'stopped') await probeHost(id);
    // 额度和模型目录共用一次唤醒，避免额度刚读到但备用账号的速度档仍为空。
    await Promise.all([readLimits(id, { force: true }), modelsFor(id, { force: true })]);
  }).catch((e) => { console.warn(`[codex] 读取停着的号的额度失败（${id}）：`, String(e?.message || e).split('\n')[0].slice(0, 200)); })
    .finally(() => running.delete(id)));
}

/**
 * 给停着的号起进程读额度。force：手动刷新，有没有读数都读；否则只管没有读数、或读数里的窗口已经重置的。
 * 读到后经 limits.mjs 的 onLimitsChange 推给界面，要在同一份回包里带上才需要等 done。
 * @returns {{ ids: string[], done: Promise<any> }} 此刻正在读的号（含之前叫起、还没读完的）
 */
export function wakeForLimits({ force = false, now = Date.now() } = {}) {
  return probeAccounts({ force, now });
}

function probeAccounts({ force = false, now = Date.now(), candidates = null }) {
  const list = listAccounts(), hidden = hiddenTwin(list);
  for (const a of candidates || list) {
    if (!running.has(a.id) && wanted(a, { force, now, hidden, catalogs: !!candidates })) wakeOne(a.id, now, force);
  }
  return { ids: [...running.keys()], done: Promise.all(running.values()) };
}

// 智能分派要在发第一条消息前知道备用号支持的档位。沿用额度探测的并发上限、退避和空闲回收。
export function wakeSpeedCatalogs(ctx) {
  if (ctx.kind === 'admin' && smartRouting(ctx)) return probeAccounts({ candidates: eligible(ctx) });
}

// 续聊不能把尚未读到的原账号目录当成缺档，否则会平白搬动会话。只等本轮原本就会使用的进程。
export async function preparePinnedCatalog(ctx, id) {
  if (!id || id === 'hub' || !smartRouting(ctx) || !catalogOutdated(id) || !eligible(ctx).some(a => a.id === id)) return;
  const job = running.get(id) || ensureHost(id).then(() => modelsFor(id));
  try { await Promise.race([job, new Promise(r => setTimeout(r, 8000).unref?.())]); }
  catch { /* 目录未知时保留原号，启动错误由实际开轮报告。 */ }
}

export function _resetWakeForTest() { triedAt.clear(); running.clear(); queue.length = 0; busy = 0; }

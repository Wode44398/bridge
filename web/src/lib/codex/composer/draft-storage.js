import { storeGet, storeSet } from '../../store.js';

const PREFIX = 'bridge-cx-draft:';
const INDEX = PREFIX + 'index';
const TTL = 30 * 86400_000;
const LIMIT = 60;

// storeSet 会吞掉本地存储配额错误，逐次整篇回读核验又会卡住手机输入。
// 保留同一页面最近使用的快照，跨线程切换和拖拽悬停无需重复解析长文本。
const snapshots = new Map();
function remember(key, data) {
  snapshots.delete(key);
  snapshots.set(key, data);
  if (snapshots.size > LIMIT) snapshots.delete(snapshots.keys().next().value);
}
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (!event.key) snapshots.clear();
    else snapshots.delete(event.key);
  });
}

// 与发送共用白名单，不能把 blob、带令牌的预览地址或服务端报错写进本机存储。
export function sendShape(list) {
  return list.map((a) => ({
    path: a.path, name: a.name, kind: a.kind, mime: a.mime, size: a.size,
    ...(a.kind === 'chat' ? { quoteId: a.quoteId || '', quoteAgent: a.quoteAgent || 'codex', count: a.count || 0 } : {}),
  }));
}

export const draftKey = (server, account, sid) => PREFIX + JSON.stringify([server, account, sid]);

function read(key) {
  try { return JSON.parse(storeGet(key) || 'null'); } catch { return null; }
}

export function loadDraft(key) {
  const d = snapshots.has(key) ? snapshots.get(key) : read(key);
  if (!Number.isFinite(d?.at) || Date.now() - d.at > TTL) return null;
  if (snapshots.has(key)) return d;
  const data = {
    at: d.at, version: d.version,
    text: typeof d.text === 'string' ? d.text : '',
    atts: Array.isArray(d.atts) ? d.atts.filter((a) => a && typeof a.path === 'string' && typeof a.name === 'string') : [],
  };
  remember(key, data);
  return data;
}

// 不同窗口可能在同一毫秒落盘；旧格式没有版本号，首次读取时才用时间戳兜底。
export function draftWriter(data) {
  return { prefix: Math.random().toString(36).slice(2) + ':', seq: 0, base: data?.version ?? data?.at };
}

export function saveDraft(key, text, atts, { writer = draftWriter(), sent = false, guarded = false, migrating = false } = {}) {
  // 跨窗口通知可能晚于回执。自动回写只认初始版本或自己写过的版本，不能只比内存快照。
  const at = Date.now();
  if (guarded || sent) {
    const current = read(key);
    if (Number.isFinite(current?.at) && at - current.at <= TTL &&
        (current.version ?? current.at) !== writer.base && !String(current.version).startsWith(writer.prefix)) {
      snapshots.delete(key);
      return false;
    }
  }
  const idx = read(INDEX);
  const keys = Array.isArray(idx) ? idx.filter(row => Array.isArray(row) && row[0] !== key &&
    typeof row[0] === 'string' && row[0].startsWith(PREFIX + '[') && Number.isFinite(row[1])) : [];
  if (text || atts.length) {
    // 上传中的本地文件无法跨刷新恢复；保留失败卡，避免下一次发送悄悄漏掉它。
    const files = sendShape(atts).map((a, i) => atts[i].error || atts[i].progress != null ? { ...a, path: '' } : a);
    const data = { at, version: writer.prefix + (++writer.seq), text, atts: files };
    remember(key, data);
    // 回执期间写的下一句如果已超配额，至少不能在刷新时恢复之前那条已发送的消息。
    if (sent) storeSet(key, null);
    storeSet(key, JSON.stringify(data));
    // 只有迁移会接着清除源键；目标写入失败就保留原件和原索引。
    if (migrating && read(key)?.version !== data.version) return false;
    keys.unshift([key, at]);
  } else {
    remember(key, null);
    storeSet(key, null);
  }
  const keep = [];
  for (const [k, stamp] of keys) {
    if (keep.length < LIMIT && at - stamp <= TTL) keep.push([k, stamp]);
    else { snapshots.delete(k); storeSet(k, null); }
  }
  storeSet(INDEX, keep.length ? JSON.stringify(keep) : null);
  return true;
}

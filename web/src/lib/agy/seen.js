// 一次工具调用让 agy 看到、听到的内容 → 界面用的条目（纯函数）。
// 服务端在工具记录上给 seen：[{ path, mime, at }]（modules/agy/server/seen-media.mjs），是送给模型的那一份，存在会话自己的目录里；
// src 是它的来处——读的是哪个文件，「在文件面板中显示」「复制路径」说的都是它；截图没有来处。
import { t } from '../i18n.js';
import { kindOf } from '../fileKinds.js';
import { classifyToolKind, bridgeToolOf, bridgeMemberId } from './logic.js';
import { pathKey } from './media.js';

const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
const extOf = (p) => (/\.([A-Za-z0-9]{1,8})$/.exec(baseName(p)) || [])[1]?.toLowerCase() || '';
const pad = (n) => String(n).padStart(2, '0');

function mediaKind(path, mime = '') {
  const m = /^(image|video|audio)\//.exec(mime);
  if (m) return m[1];
  const k = kindOf(baseName(path), mime);
  return k === 'image' || k === 'video' || k === 'audio' ? k : 'file';
}

/** 读文件的调用读的是哪个文件；别的工具（截图、生图）没有 */
export function readPathOf(tool) {
  const meta = String(tool?.kind || '').toLowerCase();
  if (meta !== 'read' && !/read|view/i.test(String(tool?.name || ''))) return '';
  if (bridgeToolOf(tool)) return '';
  const loc = Array.isArray(tool.locations) ? tool.locations[0] : null;
  return String((typeof loc === 'string' ? loc : loc?.path) || tool.args?.Path || tool.args?.path || tool.args?.AbsolutePath || '').trim();
}

const clock = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  return (h ? `${h}:${pad(Math.floor(s / 60) % 60)}` : String(Math.floor(s / 60))) + ':' + pad(s % 60);
};

/** 只看了 / 听了其中一段时写出是哪一段；整份的回空串 */
export function rangeOf(tool) {
  const o = tool?.args?.VideoOptions || tool?.args?.AudioOptions;
  const from = Number(o?.StartTime) || 0;
  const to = Number(o?.EndTime) || 0;
  return to > from ? `${clock(from)}–${clock(to)}` : '';
}

// 截图没有文件名：按那一步的动作起一个，带上时刻，存下来不会重名
function shotName(tool, at, i, ext) {
  const id = bridgeToolOf(tool);
  const act = id ? bridgeMemberId(id, tool.args || {}) : '';
  const word = /image/.test(act) || /generate_image/i.test(String(tool.name || '')) ? t('图片') : t('截图');
  const d = at ? new Date(at) : null;
  const when = d ? ` ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}` : '';
  return `${word}${when}${i ? '-' + (i + 1) : ''}.${ext || 'png'}`;
}

/**
 * [{ key, sid, path, src, name, kind: 'image'|'video'|'audio'|'file', mime, at, range, caption, raw? }]
 * 历史里服务端没给 seen 的（转录缺了、旧服务端）：读的就是媒体文件时拿原文件顶上。
 * 正在跑的这一轮不顶：那一份晚几百毫秒就到，先画原文件会闪一下，还可能没权限取。
 */
export function seenItems(tool, sid = '') {
  if (!tool || !sid) return [];
  const src = readPathOf(tool);
  let list = Array.isArray(tool.seen) ? tool.seen.filter((x) => x?.path) : [];
  if (!list.length) {
    if (tool.status !== 'completed' || typeof tool.completedAt === 'number' || !src || !/^(?:[A-Za-z]:[\\/]|[\\/])/.test(src) || mediaKind(src) === 'file') return [];
    list = [{ path: src, mime: '', at: 0, raw: true }];
  }
  const meta = classifyToolKind(tool);
  const range = rangeOf(tool);
  return list.map((m, i) => {
    const name = src ? baseName(src) : shotName(tool, m.at, i, extOf(m.path));
    return {
      key: `${sid}:${pathKey(m.path)}:${m.at || 0}`,
      sid,
      path: m.path,
      src,
      name,
      kind: mediaKind(m.path, m.mime),
      mime: m.mime || '',
      at: m.at || 0,
      range,
      caption: src ? name : meta.verb,
      // 顶上的是原文件：可能不在会话能取的目录里
      ...(m.raw ? { raw: true } : {}),
    };
  });
}

/** 一组工具看过、听过的，按先后；同一份只留一次 */
export function seenOfTools(tools, sid) {
  const out = [];
  const had = new Set();
  for (const tool of tools || []) {
    for (const it of seenItems(tool, sid)) {
      if (had.has(it.key)) continue;
      had.add(it.key);
      out.push(it);
    }
  }
  return out;
}

export function seenOfMessages(messages, sid) {
  const tools = [];
  for (const m of messages || []) {
    if (m?.role !== 'assistant') continue;
    for (const b of (m.blocks || [])) if (b?.type === 'tool') tools.push(m.toolsById?.[b.toolCallId] || b.tool);
  }
  return seenOfTools(tools, sid);
}

const READ_ARGS = new Set(['Path', 'path', 'AbsolutePath', 'toolSummary', 'ImageOptions', 'VideoOptions', 'AudioOptions']);
/** 内容已经摆出来了：读媒体文件的参数与「Showing binary file」那句返回不再占地方 */
export function mediaSaysAll(tool, items) {
  return items.length > 0 && !!items[0].src
    && Object.keys(tool?.args || {}).every((k) => READ_ARGS.has(k))
    && (!tool?.output || /Showing binary file of type/i.test(tool.output));
}

/** 统一查看器的描述符 */
export const seenDescriptor = (it) => ({
  origin: 'agy', key: it.key, id: it.sid, path: it.path, name: it.name,
  ...(it.kind === 'file' ? {} : { kind: it.kind }),
  ...(it.mime ? { mime: it.mime } : {}),
  ...(it.src ? { srcPath: it.src } : {}),
  ...(it.at ? { v: it.at } : {}),
});

/** 点开一张图：和这个会话里看过的其他图排成一组，左右可翻；视频、音频、文档单独打开 */
export function seenGallery(item, all) {
  if (item.kind !== 'image') return { items: [item], index: 0 };
  const images = all.filter((x) => x.kind === 'image' && !x.raw);
  const index = images.findIndex((x) => x.key === item.key);
  return index < 0 ? { items: [item], index: 0 } : { items: images, index };
}

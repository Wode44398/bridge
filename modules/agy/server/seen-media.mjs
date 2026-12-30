// 一次工具调用让 agy 真正看到、听到的内容：读图、看视频、听音频、浏览器与电脑截图。
//
// agy 把送给模型的那一份存在会话自己的目录里（.tempmediaStorage、.system_generated/logs/media），路径写在转录
// GENERIC 步骤的 media 里。ACP 的 tool_call_update 不带它，历史与实时都得从转录取：
//   · 历史（disk-history.mjs / subagents.mjs）还原步骤时顺手带上；
//   · 实时由 makeSeenWatch 盯着这一轮新写进转录的步骤，对上工具调用后补发一条 tool-update。
// 给前端的是存下来的那一份而不是原文件：原文件之后会被改写、删除，截图这类压根没有原文件。

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { isPathInside } from '@bridge/core/runtime/http-file.mjs';
import { sessionBrainDir } from './background.mjs';
import { bridgeCallView } from './mcp/call-mcp-tool.mjs';
import { foldAgyPath, normalizeAgyPath } from './paths.mjs';

const MAX_PER_STEP = 12;
const READ_MAX = 32 * 1024 * 1024;   // 一次最多补读这么多转录，超出就放弃这一轮的实时补发（重开会话仍有）
const MEDIA_EXT = 'png|jpe?g|webp|gif|bmp|avif|heic|heif|mp4|webm|mov|m4v|mkv|avi|mp3|wav|m4a|aac|ogg|flac|opus|pdf';
const MEDIA_FILE_RE = new RegExp(`\\.(?:${MEDIA_EXT})$`, 'i');
const INTERNAL_MEDIA_RE = new RegExp(`^\\.system_generated/(?:logs/media/step_\\d+_media_\\d+|steps/\\d+/media_\\d+)\\.(?:${MEDIA_EXT})$`, 'i');

/** 转录里的一步 → 它送给模型的媒体 [{ path, mime, at }]；没有时回空数组。at 是这一步的时刻，前端拿它给地址换版本。 */
export function seenOf(step, platform = process.platform) {
  const out = [];
  const at = Date.parse(step?.created_at || '') || 0;
  for (const m of (Array.isArray(step?.media) ? step.media : [])) {
    const p = normalizeAgyPath(m?.uri || m?.path || '', platform);
    if (!p) continue;
    out.push({ path: p, mime: String(m.mime_type || m.mimeType || ''), at });
    if (out.length >= MAX_PER_STEP) break;
  }
  return out;
}

/** agy 内部目录（.system_generated）里唯一可以给出去的一类：送给模型看过、听过的媒体。两个参数都要是真实路径。 */
export function isSeenMedia(file, brainDir) {
  if (!brainDir || !isPathInside(file, brainDir)) return false;
  return INTERNAL_MEDIA_RE.test(path.relative(brainDir, file).split(path.sep).join('/'));
}

// 会带回媒体的调用：读媒体文件、bridge 与其他 MCP 工具（截图）、自带生图。别的一律不看，免得每跑一条命令都去读转录
function mayBringMedia(name, args) {
  const n = String(name || '').toLowerCase();
  if (/^(?:mcp_|call_mcp_tool$|generate_image$)/.test(n)) return true;
  return /read|view/.test(n) && MEDIA_FILE_RE.test(readPathOf(args));
}

const readPathOf = (args) => String(args?.Path || args?.path || args?.AbsolutePath || args?.TargetFile || '');

function argsKey(args) {
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
    return v;
  };
  const { toolSummary: _summary, ...rest } = args && typeof args === 'object' ? args : {};
  try { return JSON.stringify(norm(rest)); } catch { return ''; }
}

function callOf(tc) {
  let args = tc?.args;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
  return bridgeCallView(String(tc?.name || ''), args && typeof args === 'object' && !Array.isArray(args) ? args : {});
}

function fileSize(file) {
  try { return statSync(file).size; } catch { return 0; }
}

/**
 * 盯住一轮里新写进转录的媒体步骤。在这一轮的提示词送出之前创建（记下转录此刻的长度，只看之后写入的）。
 *   note(evt)   喂 tool / tool-update 事件；工具做完后隔一会儿去读转录（agy 先发事件、后落盘，差几百毫秒）
 *   flush()     这一轮收尾时同步读最后一次
 *   onSeen(toolCallId, seen)  每个工具调用最多一次
 * 转录里没有 ACP 的 toolCallId，按「同名、参数相同、先后顺序」对；参数对不上时退到同名里最早没配过的那个。
 * 被插话、停止打断的调用在转录里没有结果，所以先从收尾状态和这一步一致的里挑，不然后面同参数的会整体错开一位。
 */
export function makeSeenWatch({ dataDir, sessionId, onSeen, delays = [350, 1200, 3000] }) {
  const dir = sessionBrainDir(dataDir, sessionId);
  const file = dir ? path.join(dir, '.system_generated', 'logs', 'transcript_full.jsonl') : '';
  let offset = file ? fileSize(file) : 0;
  let closed = !file;
  const live = new Map();   // toolCallId → { id, name, args, state: ''|'completed'|'failed', taken }
  let queue = [];           // 转录里已发起、还没等到结果的调用
  const timers = new Set();

  function newSteps() {
    const size = fileSize(file);
    if (size < offset) offset = 0;   // 会话被回滚，转录重写过
    if (size === offset) return [];
    if (size - offset > READ_MAX) { close(); return []; }
    const buf = Buffer.alloc(size - offset);
    let n = 0;
    try {
      const fd = openSync(file, 'r');
      try { n = readSync(fd, buf, 0, buf.length, offset); } finally { closeSync(fd); }
    } catch { return []; }
    const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1;   // 半行留到下次
    offset += end;
    const steps = [];
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try { steps.push(JSON.parse(line)); } catch {}
    }
    return steps;
  }

  function take(call, failed) {
    const open = [...live.values()].filter((x) => !x.taken && x.name === call.name);
    const key = argsKey(call.args);
    const p = foldAgyPath(readPathOf(call.args));
    const same = open.filter((x) => argsKey(x.args) === key);
    const near = same.length || !p ? same : open.filter((x) => foldAgyPath(readPathOf(x.args)) === p);
    const want = failed ? 'failed' : 'completed';
    const hit = near.find((x) => x.state === want) || near.find((x) => !x.state)
      || (p ? null : open.find((x) => x.state === want));
    if (hit) hit.taken = true;
    return hit;
  }

  function scan() {
    if (closed) return;
    for (const step of newSteps()) {
      if (step?.type === 'USER_INPUT') queue = [];
      if (Array.isArray(step?.tool_calls)) for (const tc of step.tool_calls) if (tc?.name) queue.push(callOf(tc));
      if (step?.type !== 'GENERIC') continue;
      const call = queue.shift();
      if (!call || !mayBringMedia(call.name, call.args)) continue;
      const hit = take(call, step.status === 'ERROR');
      const seen = hit ? seenOf(step) : [];
      if (seen.length) { try { onSeen(hit.id, seen); } catch {} }
    }
  }

  function close() {
    closed = true;
    for (const tm of timers) clearTimeout(tm);
    timers.clear();
  }

  return {
    note(evt) {
      const tool = evt?.tool;
      if (closed || !tool?.toolCallId || (evt.type !== 'tool' && evt.type !== 'tool-update')) return;
      const rec = live.get(tool.toolCallId) || { id: tool.toolCallId, name: '', args: {}, state: '', taken: false };
      if (tool.name) rec.name = String(tool.name);
      if (tool.args && Object.keys(tool.args).length) rec.args = tool.args;
      if (!mayBringMedia(rec.name, rec.args)) return;
      live.set(rec.id, rec);
      if (rec.state || !tool.status || /^(?:in_progress|pending)$/.test(tool.status)) return;
      rec.state = tool.status === 'completed' ? 'completed' : 'failed';
      if (rec.state === 'failed') return;
      for (const ms of delays) {
        const tm = setTimeout(() => { timers.delete(tm); if (!rec.taken) scan(); }, ms);
        tm.unref?.();
        timers.add(tm);
      }
    },
    flush: scan,
    close,
  };
}

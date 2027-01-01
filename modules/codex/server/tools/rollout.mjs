// 原生清单在 session_meta，模型看到的工具以它为准。只到台账选定的 home 找完整编号，
// 不接收浏览器或成员进程传来的路径。常规续聊只读首行，图片等大块内容不进内存。
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { createZstdDecompress } from 'node:zlib';
import { dayDirs } from '../subagents/homes.mjs';
import { ROLLOUT_RE, THREAD_RE, findRollouts } from '../pool/homes.mjs';
import { isHubNamespace } from './updates.mjs';

const invalid = () => Object.assign(new Error('无法核对原生会话记录，原会话已保留。'), { status: 409 });
const pad = (n) => String(n).padStart(2, '0');

async function locate(home, id) {
  if (!home || !THREAD_RE.test(id)) throw invalid();
  const root = path.join(home, 'sessions');
  let files = [];
  if (id[14] === '7') {
    for (const day of dayDirs(id)) {
      const dir = path.join(root, day);
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.isFile() && ROLLOUT_RE.exec(e.name)?.[4] === id) files.push(path.join(dir, e.name));
      }
    }
  } else files = findRollouts(root, id);
  const plain = files.filter(file => file.endsWith('.jsonl'));
  if (plain.length) files = plain;
  if (files.length !== 1) throw invalid();
  const file = files[0];
  if (await realpath(file) !== path.join(await realpath(home), path.relative(home, file))) throw invalid();
  return file;
}

async function* records(file, id) {
  const input = createReadStream(file);
  const stream = file.endsWith('.zst') ? input.pipe(createZstdDecompress()) : input;
  if (stream !== input) input.on('error', e => stream.destroy(e));
  try {
    const parts = [];
    let size = 0, head = true;
    for await (const chunk of stream) {
      if (!head) { yield chunk; continue; }
      const end = chunk.indexOf(10);
      const piece = end < 0 ? chunk : chunk.subarray(0, end);
      size += piece.length;
      if (size > 4 * 1024 * 1024) throw invalid();
      parts.push(piece);
      if (end < 0) continue;
      const meta = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const p = meta?.payload;
      if (meta?.type !== 'session_meta' || (p?.id || p?.session_id) !== id
        || (p.dynamic_tools != null && !Array.isArray(p.dynamic_tools))) throw invalid();
      yield meta;
      head = false;
      if (end + 1 < chunk.length) yield chunk.subarray(end + 1);
    }
    if (head) throw invalid();
  } finally { input.destroy(); }
}

async function version(file) {
  const st = await stat(file, { bigint: true });
  return [st.ino, st.size, st.mtimeNs].join('-');
}

export async function toolRollout(home, id) {
  const file = await locate(home, id);
  const stamp = await version(file);
  for await (const header of records(file, id)) {
    return { home, file, id, stamp, tools: header.payload.dynamic_tools || [] };
  }
}

export async function checkSource(source) {
  if (await version(source.file) !== source.stamp) throw invalid();
}

// thread/fork 忽略 dynamicTools，且分页线程不接受替代原路径；去掉分页标记会丢失旧轮次的条目。
// 用独立编号保留原生记录的其余字节（含工具结果、压缩点、history_base），让 Codex 在新编号上自行建立索引。
async function* copyWithTools(source, id, specs, now, maxBytes) {
  let size = 0, endsLine = false;
  for await (const piece of records(source.file, source.id)) {
    if (!Buffer.isBuffer(piece)) {
      const p = piece.payload;
      const other = (p.dynamic_tools || []).filter(t => t?.type !== 'namespace' || !isHubNamespace(t.name));
      p.dynamic_tools = [...other, ...specs];
      p.forked_from_id = source.id;
      p.id = p.session_id = id;
      p.timestamp = piece.timestamp = now.toISOString();
      yield JSON.stringify(piece) + '\n';
      endsLine = true;
    } else {
      size += piece.length;
      if (maxBytes && size > maxBytes) throw invalid();
      endsLine = piece.at(-1) === 10;
      yield piece;
    }
  }
  if (!endsLine) throw invalid();
  await checkSource(source);
}

export async function copyToolRollout(source, id, specs, member) {
  if (!THREAD_RE.test(id) || id === source.id) throw invalid();
  const now = new Date();
  const day = [String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate())];
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join('-');
  const dir = path.join(source.home, 'sessions', ...day);
  await mkdir(dir, { recursive: true });
  if (await realpath(dir) !== path.join(await realpath(source.home), 'sessions', ...day)) throw invalid();
  const file = path.join(dir, 'rollout-' + day.join('-') + 'T' + time + '-' + id + '.jsonl');
  const handle = await open(file, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(copyWithTools(source, id, specs, now, member ? 256 << 20 : 0));
      await handle.sync();
    } finally { await handle.close(); }
  } catch (e) {
    await unlink(file).catch(() => {});
    throw e;
  }
  return file;
}

import { constants } from 'node:fs';
import { lstat, mkdir, open, opendir, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parseOwnerKey } from '@bridge/core/runtime/principal.mjs';
import { generatedDir, kindOf } from '../agents/codex/artifacts.mjs';
import { recordHomes } from '../member/records.mjs';
import { ownsThread, threadKnown } from '../ownership.mjs';
import { movedHome, THREAD_RE } from '../pool/homes.mjs';

const invalid = () => Object.assign(new Error('无法安全复制会话图片，原会话已保留。'), { status: 409 });
const MEMBER_IMAGES = 512, MEMBER_MIB = 256;
const tooLarge = () => Object.assign(new Error(`此会话的生成图片超过 ${MEMBER_IMAGES} 张或 ${MEMBER_MIB} MiB，原会话已保留。`),
  { status: 413, code: 'fork-image-limit' });
const inspect = file => lstat(file, { bigint: true });
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const plain = st => st.isFile() && st.nlink === 1n;
const unchanged = (a, b) => a.size === b.size && a.mtimeNs === b.mtimeNs;

async function directory(dir) {
  const st = await inspect(dir);
  if (!st.isDirectory() || path.relative(dir, await realpath(dir))) throw invalid();
  return st;
}

// 与取图接口使用同一范围。成员可以编辑侧车，不能靠附件路径或 parentId 扩大搜索范围。
async function imagesOf(ctx, { home, sessionId, seat }, wanted) {
  if (!home || !THREAD_RE.test(sessionId) || !ownsThread(ctx, sessionId)) throw invalid();
  const who = parseOwnerKey(ctx.key);
  const moved = who?.kind === 'user' && movedHome(who.id);
  const files = new Map();
  // 成员可写生图目录。先跨所有账号合计文件数和大小，再创建副本，避免大量空文件或稀疏文件耗尽磁盘。
  const limited = !wanted && (seat || ctx.kind !== 'admin');
  let bytes = 0n;
  for (const root of new Set([home, moved, ...recordHomes(ctx)].filter(Boolean))) {
    const dir = generatedDir(root, sessionId);
    try { await directory(dir); }
    catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    for await (const entry of await opendir(dir)) {
      const name = entry.name;
      if ((wanted && !wanted.has(name)) || !entry.isFile() || /[\\:]/.test(name) || kindOf(name) !== 'image') continue;
      const file = path.join(dir, name);
      const st = await inspect(file);
      if (!plain(st)) continue;
      bytes += st.size;
      if (limited && (files.size >= MEMBER_IMAGES || bytes > BigInt(MEMBER_MIB << 20))) throw tooLarge();
      // 原生文件名含生成编号。若不同账号留有同名文件，不能静默用其中一张替换另一张。
      if (files.has(name)) throw invalid();
      files.set(name, { file, st });
    }
  }
  return files;
}

// 历史里可能是迁移前机器的绝对路径，只把目录末尾用于匹配已核实的副本，不拿它访问磁盘。
function generatedName(value, id) {
  if (typeof value !== 'string') return '';
  const m = /(?:^|[\\/])generated_images[\\/]([^\\/]+)[\\/]([^\\/]+)$/.exec(value);
  return m && THREAD_RE.test(m[1]) && (!id || id === m[1]) ? m[2] : '';
}

// 原生记录原样继承，连续升级时 savedPath 甚至还指向最早的祖先。只查当前分支自己的图片。
export async function rewriteForkItems(ctx, t, items) {
  if (!t.meta?.parentId || !items?.length) return items;
  const wanted = new Set(items.filter(item => item?.type === 'imageGeneration')
    .map(item => generatedName(item.savedPath || item.path)).filter(Boolean));
  if (!wanted.size) return items;
  const files = await imagesOf(ctx, t, wanted).catch(() => null);
  if (!files?.size) return items;
  return items.map(item => {
    if (item?.type !== 'imageGeneration') return item;
    const file = files.get(generatedName(item.savedPath || item.path))?.file;
    if (!file) return item;
    return { ...item, ...(item.savedPath && { savedPath: file }), ...(item.path && { path: file }) };
  });
}

export async function copyForkImages(ctx, t, id) {
  if (!THREAD_RE.test(id) || id === t.sessionId || threadKnown(id)) throw invalid();
  const files = await imagesOf(ctx, t);
  if (!files.size) return null;
  const dir = generatedDir(t.home, id);
  await directory(t.home);
  await mkdir(path.dirname(dir), { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
  await directory(path.dirname(dir));
  await mkdir(dir, { mode: 0o700 });
  const created = await directory(dir);
  const written = new Map();

  // 原生线程可能已经在这个目录里写了新图。只回收本次独占创建的文件，绝不递归删除。
  async function undo() {
    if (!same(created, await directory(dir).catch(() => ({})))) return;
    for (const [name, { initial, final }] of written) {
      const file = path.join(dir, name);
      const now = await inspect(file).catch(() => null);
      if (!now || !same(initial, now) || (final && !unchanged(final, now))) continue;
      await unlink(file).catch(() => {});
    }
    await rmdir(dir).catch(() => {});
  }

  try {
    for (const [name, { file, st }] of files) {
      const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      try {
        const source = await input.stat({ bigint: true });
        if (!plain(source) || !same(st, source) || !unchanged(st, source) || path.relative(file, await realpath(file))) throw invalid();
        const dest = path.join(dir, name);
        const output = await open(dest, 'wx', 0o600);
        try {
          written.set(name, { initial: await output.stat({ bigint: true }) });
          if (!same(created, await directory(dir))) throw invalid();
          // 打开后仍可能被追加。读取终点只用计入总量的长度，不能一路读到新的文件尾。
          if (st.size) await output.writeFile(input.createReadStream({ autoClose: false, start: 0, end: Number(st.size) - 1 }));
        } finally { await output.close(); }
        const entry = written.get(name);
        entry.final = await inspect(dest);
        if (!same(entry.initial, entry.final) || !plain(entry.final) || entry.final.size !== st.size
          || !unchanged(st, await input.stat({ bigint: true }))) throw invalid();
      } finally { await input.close(); }
    }
  } catch (e) { await undo(); throw e; }

  function rewriteTurns(turns) {
    return turns.map(turn => !Array.isArray(turn?.attachments) ? turn : {
      ...turn, attachments: turn.attachments.map(item => {
        const name = generatedName(item?.path, t.sessionId);
        return written.has(name) ? { ...item, path: path.join(dir, name) } : item;
      }),
    });
  }
  return { rewriteTurns, undo };
}

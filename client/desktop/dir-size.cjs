'use strict';

// 文件夹递归大小（工作空间列表「大小」列）。
//
// Windows 资源管理器列表里文件夹那一格是空的，因为递归统计很贵；这里在主进程后台算：
// - 每个请求方（窗口 + 面板实例）同一时刻只有一个作业，新请求取消旧作业（切目录不留尾巴）；
// - 递归途中每个【完整】算完的子目录都进缓存，所以进子目录、或旧作业被取消后重算，都能复用；
// - 文件变化由调用方 invalidate(绝对路径)：清掉该路径的全部祖先（它们的总量变了）与全部后代
//  （改名/删除后同名新目录不能吃旧数）；另有 TTL 兜底 watcher 覆盖不到的目录；
// - 符号链接/目录联接不跟随（与资源管理器「属性」同口径），OneDrive 占位文件这类非链接
//   reparse point 照常计入（readdir 把一切 reparse point 都报成 link，要 lstat 再判一次）；
// - 单个目标超过 maxEntries 项就停，结果标 partial（界面显示「≥」），不进缓存。

const fsp = require('fs/promises');
const path = require('path');

const CANCELLED = Symbol('dir-size-cancelled');

function createDirSizer({
  fs = fsp,
  maxEntries = 500_000,
  ttlMs = 10 * 60_000,
  cacheMax = 20_000,
  concurrency = 2,
  statBatch = 16,
  progressMs = 450,
  now = () => Date.now(),
  platform = process.platform,
} = {}) {
  const cache = new Map();          // normKey → { size, files, at }
  const jobs = new Map();           // client → job
  let seq = 0;

  const norm = (p) => {
    let s = path.resolve(String(p));
    if (s.length > 3) s = s.replace(/[\\/]+$/, '');
    return platform === 'win32' ? s.toLowerCase() : s;
  };

  function cacheGet(key) {
    const hit = cache.get(key);
    if (!hit) return null;
    if (now() - hit.at > ttlMs) { cache.delete(key); return null; }
    return hit;
  }
  function cacheSet(key, value) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > cacheMax) cache.delete(cache.keys().next().value);
  }

  function dropAncestors(key) {
    // 祖先：逐级 dirname 到盘根
    let cur = key;
    for (let guard = 0; guard < 128; guard++) {
      const parent = norm(path.dirname(cur));
      if (parent === cur) break;
      cache.delete(parent);
      cur = parent;
    }
  }

  // deep=false：只作废它自己与祖先（「往这个文件夹里放了东西」，子树没变，别白白重算）。
  function invalidate(absPath, { deep = true } = {}) {
    if (!absPath) return;
    invalidateMany([absPath], { deep });
  }

  // 一批路径一起作废（文件事件按批 flush 时用）：后代扫描只走一遍缓存键，而不是每条事件把两万个键展开一次。
  // Map 边遍历边删是安全的（删掉的项不会再被访问到），不必先拷一份键数组。
  function invalidateMany(absPaths, { deep = true } = {}) {
    const sep = platform === 'win32' ? '\\' : path.sep;
    const prefixes = [];
    for (const p of absPaths || []) {
      if (!p) continue;
      const key = norm(p);
      cache.delete(key);
      dropAncestors(key);
      if (deep) prefixes.push(key.endsWith(sep) ? key : key + sep);
    }
    if (!prefixes.length || !cache.size) return;
    for (const k of cache.keys()) {
      for (const prefix of prefixes) if (k.startsWith(prefix)) { cache.delete(k); break; }
    }
  }

  async function walk(abs, job, onBytes) {
    if (job.cancelled) throw CANCELLED;
    const key = norm(abs);
    const cached = cacheGet(key);
    if (cached) { onBytes(cached.size, cached.files); return { size: cached.size, files: cached.files, partial: false }; }
    let entries;
    try { entries = await fs.readdir(abs, { withFileTypes: true }); }
    catch { return { size: 0, files: 0, partial: false }; }   // 无权限/已消失：按 0 计，与资源管理器一样静默跳过
    let size = 0, files = 0, partial = false;
    const dirs = [];
    const toStat = [];
    for (const ent of entries) {
      if (ent.isDirectory()) dirs.push(path.join(abs, ent.name));
      else toStat.push(path.join(abs, ent.name));
    }
    for (let i = 0; i < toStat.length; i += statBatch) {
      if (job.cancelled) throw CANCELLED;
      if (job.entries >= maxEntries) { partial = true; break; }
      const batch = toStat.slice(i, i + statBatch);
      const stats = await Promise.all(batch.map((p) => fs.lstat(p).catch(() => null)));
      job.entries += batch.length;
      let bSize = 0, bFiles = 0;
      for (let j = 0; j < batch.length; j++) {
        const st = stats[j];
        if (!st || st.isSymbolicLink()) continue;
        if (st.isDirectory()) { dirs.push(batch[j]); continue; }   // 非链接的 reparse 目录
        bSize += Number(st.size) || 0; bFiles += 1;
      }
      size += bSize; files += bFiles;
      onBytes(bSize, bFiles);
    }
    for (const dir of dirs) {
      if (partial) break;
      if (job.cancelled) throw CANCELLED;
      if (job.entries >= maxEntries) { partial = true; break; }
      job.entries += 1;
      const r = await walk(dir, job, onBytes);
      size += r.size; files += r.files;
      if (r.partial) partial = true;
    }
    if (!partial) cacheSet(key, { size, files, at: now() });
    return { size, files, partial };
  }

  // targets: [{ key, abs }]；emit({ key, size, files, partial, done }) 逐个推送。
  // 返回 { jobId, results }：results 是命中缓存、当场就有的那部分（其余随后 emit）。
  function start(client, targets, emit) {
    cancel(client);
    const job = { id: ++seq, cancelled: false };
    jobs.set(client, job);
    const results = {};
    const pending = [];
    for (const t of targets || []) {
      const hit = cacheGet(norm(t.abs));
      if (hit) results[t.key] = { size: hit.size, files: hit.files, partial: false };
      else pending.push(t);
    }
    (async () => {
      let next = 0;
      const worker = async () => {
        while (!job.cancelled && next < pending.length) {
          const t = pending[next++];
          const tj = { get cancelled() { return job.cancelled; }, entries: 0 };   // entries 按目标计上限
          let bytes = 0, count = 0, lastEmit = now();
          const onBytes = (b, f) => {
            bytes += b; count += f;
            if (now() - lastEmit >= progressMs) { lastEmit = now(); emit({ key: t.key, size: bytes, files: count, partial: true, done: false }); }
          };
          try {
            const r = await walk(t.abs, tj, onBytes);
            if (!job.cancelled) emit({ key: t.key, size: r.size, files: r.files, partial: r.partial, done: true });
          } catch (error) {
            if (error === CANCELLED) return;
            emit({ key: t.key, error: String(error?.message || error), done: true });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, pending.length)) }, worker));
      if (jobs.get(client) === job) jobs.delete(client);
    })();
    return { jobId: job.id, results };
  }

  function cancel(client) {
    const job = jobs.get(client);
    if (job) { job.cancelled = true; jobs.delete(client); }
  }

  return { start, cancel, invalidate, invalidateMany, get cacheSize() { return cache.size; }, get activeJobs() { return jobs.size; } };
}

module.exports = { createDirSizer };

// Shared filesystem helpers + traversal guards used by multiple routes/handlers.
// Resolves a session id to its on-disk paths under the SDK's PROJECTS_DIR layout,
// and sanitizes user-supplied filenames before they touch UPLOADS.

import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readdirSync, statSync, lstatSync, realpathSync, rmSync } from 'node:fs';

// Program assets and mutable runtime data are the same directory in the classic
// server checkout. Packaged desktop clients set BRIDGE_DATA_ROOT so upgrades can
// replace the program tree without touching sessions, caches, uploads or config.
export const PROGRAM_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DATA_ROOT = path.resolve(process.env.BRIDGE_DATA_ROOT || PROGRAM_ROOT);

// Where the SDK writes a session transcript: <CLAUDE_CONFIG_DIR or ~/.claude>/
// projects/<encoded-cwd>/. admin passes configDir=null (host ~/.claude); each user
// passes their per-account configDir, so we read exactly what their Claude wrote.
// Resolve home lazily on EVERY call — never freeze it at module load. The server can
// be (re)started from a context whose USERPROFILE isn't ready yet (a tunnel trigger,
// a stray shell); a frozen home would then pin /api/sessions to a wrong/empty dir for
// the whole process lifetime. The SDK child that WRITES transcripts resolves home at
// spawn time, so reading at runtime too keeps reader and writer on the same ~/.claude.
function homeProjects() { return path.join(os.homedir(), '.claude', 'projects'); }
// configDir=null（admin）时按 SDK 子进程【实际会用的】位置读：进程环境里的 CLAUDE_CONFIG_DIR
// 优先，没有才是 ~/.claude。子进程继承本进程环境，读写就此对齐——正式服没设这个变量、
// 行为一字不变；测试服的启动器设了它，此前读写分家：会话列表恒空、重开会话一律 404。
export function projectsBase(configDir) {
  if (configDir) return path.join(configDir, 'projects');
  const envDir = String(process.env.CLAUDE_CONFIG_DIR || '').trim();
  return envDir ? path.join(envDir, 'projects') : homeProjects();
}

// The Agent SDK derives a per-cwd subfolder by replacing non-alnum with '-'.
export function sessionsDir(cwd, configDir) {
  return path.join(projectsBase(configDir), String(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
}

// Resolve and validate a session id to its on-disk paths, guarding traversal.
export function sessionPaths(id, cwd, configDir) {
  if (!/^[0-9a-fA-F-]{8,}$/.test(id)) return null;
  const dir = sessionsDir(cwd, configDir);
  const file = path.join(dir, id + '.jsonl');
  const subdir = path.join(dir, id);
  if (!path.resolve(file).startsWith(path.resolve(dir) + path.sep)) return null;
  return { dir, file, subdir };
}

export function sanitizeName(name) {
  const base = String(name).split(/[\\/]/).pop() || 'file';
  // 开头的点要保留：工作空间要能像资源管理器那样显示/新建 .gam、.env 这种名字。
  // 但 '.' 与 '..' 必须挡死——它们不是名字，是路径语义（分隔符已在上一行剔掉）。
  const clean = base.replace(/[\x00-\x1f:*?"<>|]/g, '_').slice(0, 120);
  if (clean === '.' || clean === '..') return 'file';
  return clean || 'file';
}

// bsdtar 在文件列表中还认 @ 开头的存档引用，单用 -- 只能结束选项解析。
// 加相对目录前缀保留字面文件名，普通项的存档路径不变。
export function tarOperand(target) {
  const name = path.basename(target);
  return /^[-@]/.test(name) ? './' + name : name;
}

// 解包后清扫符号链接/junction：压缩包里塞一个指向包外的 symlink，落地后 /api/file 读、
// delete 删都会顺着链接越出沙箱（extensions.mjs 的 sanitizeTree 同款结论）。这里只剔链接、
// 不动普通文件——用户自己的压缩包内容不该被误删。lstat 不跟随链接，junction 在 Node 里
// 也按 symlink 上报。发布前必须完整检查，读不了或清不掉就让调用方丢弃暂存目录。
export function stripLinks(dir, { exclude } = {}) {
  let removed = 0;
  const links = new Map();
  const root = realpathSync.native(dir);
  if (!lstatSync(dir).isDirectory()) throw new Error('解压暂存目录无效');
  const pending = [root];
  while (pending.length) {
    const folder = pending.pop();
    if (path.relative(folder, realpathSync.native(folder))) throw new Error('解压目录位置已变更');
    for (const n of readdirSync(folder)) {
      const p = path.join(folder, n);
      const st = lstatSync(p, { bigint: true });
      if (st.isSymbolicLink() || exclude?.(n)) {
        rmSync(p, { recursive: true, force: true });
        removed++;
      } else if (st.isDirectory()) {
        pending.push(p);
      } else if (!st.isFile()) {
        throw new Error('解压内容含有特殊文件');
      } else if (st.nlink > 1n) {
        const key = st.dev + ':' + st.ino;
        const hit = links.get(key) || { path: p, count: 0n };
        hit.count++;
        links.set(key, hit);
      }
    }
  }
  // tar 可以正常保存硬链接。同一文件的全部名字都在本次导入中才可保留。
  for (const hit of links.values()) {
    if (lstatSync(hit.path, { bigint: true }).nlink !== hit.count) throw new Error('解压内容中的硬链接不属于当前目录');
  }
  return removed;
}

// Opportunistic cleanup: delete abandoned chunked-upload fragments (.part-<id>) in
// `dir` older than maxAgeMs. An in-progress / resuming upload keeps its .part mtime
// fresh, so this only ever removes truly orphaned parts. Best-effort, never throws.
export function sweepStaleParts(dir, maxAgeMs = 6 * 60 * 60 * 1000) {
  let names;
  try { names = readdirSync(dir); } catch { return; }
  const now = Date.now();
  for (const n of names) {
    if (!n.startsWith('.part-')) continue;
    try { if (now - statSync(path.join(dir, n)).mtimeMs > maxAgeMs) rmSync(path.join(dir, n), { force: true }); } catch {}
  }
}

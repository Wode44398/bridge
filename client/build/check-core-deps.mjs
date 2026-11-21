// 出包闸门：核心代码（<App>/src 下、非测试的 .mjs/.js）顶层静态 import 的第三方包，必须都装在 <App>/node_modules 里。
//
// 起因（2026-11-13，公开版 v2026.11.13.0849）：核心新加的 model-hub/vertex.mjs 顶层 import 了 google-auth-library，
// stage.ps1 却按老规矩把它当「只有 Vertex 扩展用」卸掉了——装机版一启动 ERR_MODULE_NOT_FOUND、退出码 1，服务端整台起不来。
// 开发机仓库根上什么包都有，冒烟和单测都测不出来，只能在打出来的主包上查。
//
// 只查静态 import / export…from（缺了就是启动即崩）；动态 import() 各处自带 try/catch、按需加载，不在此列。
// 用法：node check-core-deps.mjs <App 目录>     缺包退出码 1 并列出「谁引的哪个包」。

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

const app = path.resolve(process.argv[2] || '.');
const src = path.join(app, 'src');
if (!existsSync(src)) { console.error('[check-core-deps] 找不到 ' + src); process.exit(2); }

const BUILTIN = new Set(builtinModules);
const STATIC_RE = /^\s*(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
const pkgOf = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

function* walk(dir) {
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const p = path.join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p);
    else if (/\.(mjs|js)$/.test(n) && !/\.test\.(mjs|js)$/.test(n)) yield p;
  }
}

const missing = new Map();   // 包名 → [引用它的文件]
let files = 0;
for (const f of walk(src)) {
  files++;
  const text = readFileSync(f, 'utf8');
  for (const m of text.matchAll(STATIC_RE)) {
    const spec = m[1];
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || spec.startsWith('@bridge/')) continue;
    if (/^[a-z]:[\\/]/i.test(spec) || spec.startsWith('file:') || spec.startsWith('data:')) continue;
    const pkg = pkgOf(spec);
    if (BUILTIN.has(pkg)) continue;
    if (existsSync(path.join(app, 'node_modules', pkg, 'package.json'))) continue;
    if (!missing.has(pkg)) missing.set(pkg, []);
    missing.get(pkg).push(path.relative(app, f));
  }
}

if (missing.size) {
  console.error('[check-core-deps] 核心代码静态引用了主包里没有的包（装机版会启动即崩）：');
  for (const [pkg, by] of missing) console.error('  ' + pkg + '  ← ' + [...new Set(by)].slice(0, 5).join('、'));
  process.exit(1);
}
console.log(`[check-core-deps] 通过：${files} 个核心文件的静态依赖都在主包里`);

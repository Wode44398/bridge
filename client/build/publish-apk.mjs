#!/usr/bin/env node
//
// 把手机 App（离线 apk）传到阿里云 OSS 镜像，供服务端形态（VPS，不在那上面构建 apk）发给手机更新。
// 三端拆分 P5：服务端 config.json 写 "apkMirror": "<这里打印的清单地址>"，它每 30 分钟拉一次清单，
// 本地没有 apk 时 /api/app/version 报镜像那份、/api/app/download 302 到镜像。
//
// 用法（在 client 目录）：
//   node build\publish-apk.mjs                       传 claude-bridge 根目录里版本号最新的 ClaudeBridge-offline-*.apk
//   node build\publish-apk.mjs <apk 路径>            传指定的包
//   node build\publish-apk.mjs --dry-run             只打印要传到哪
//   选项 --repo <claude-bridge 仓库>（默认：client\ 的上一级是 bridge 仓库就用它，否则环境变量 BRIDGE_REPO，
//   再不然是用户目录下的 claude-bridge）：版本号 / 名字 / 发版说明从它的
//   src/config/versions.mjs 读——所以要在出这个包的那份代码上跑。
//
// 凭据与桶配置同 publish-mirror.mjs（build\mirror-secret.json 或环境变量）。对象键：
//   <prefix>/apk/<sha256>/<文件名>   安装包（带 sha，不可枚举、同版覆盖不串）
//   <prefix>/apk/latest.json          清单（固定地址，no-cache）
//
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadMirrorConfig, publish, putJson, checkMirror } from './publish-mirror.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 默认仓库：与 stage.ps1 同一套判断（仓内布局 > BRIDGE_REPO > 用户目录下的 claude-bridge），源码里不写死任何人的路径
function defaultRepo() {
  const up = path.resolve(HERE, '..', '..');
  if (fs.existsSync(path.join(up, 'src', 'server.mjs'))) return up;
  return process.env.BRIDGE_REPO || path.join(os.homedir(), 'claude-bridge');
}

function args(argv) {
  const out = { dryRun: argv.includes('--dry-run'), repo: defaultRepo(), apk: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--repo') out.repo = argv[++i];
    else if (!argv[i].startsWith('--')) out.apk = argv[i];
  }
  return out;
}

function newestApk(repo) {
  const files = fs.readdirSync(repo).filter((f) => /^ClaudeBridge-offline-\d+\.apk$/.test(f));
  files.sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
  return files[0] ? path.join(repo, files[0]) : '';
}

async function main(argv) {
  const a = args(argv);
  const apk = a.apk || newestApk(a.repo);
  if (!apk || !fs.existsSync(apk)) { console.error('找不到 apk（先 build-apk.ps1 出包，或把路径作为参数传进来）'); return 1; }
  const v = await import(pathToFileURL(path.join(a.repo, 'src', 'config', 'versions.mjs')).href);
  const fileCode = Number(path.basename(apk).match(/(\d+)\.apk$/)?.[1] || 0);
  if (fileCode && fileCode !== v.APP_VERSION_CODE) {
    console.error(`包的版本号 ${fileCode} 和 ${a.repo} 里 versions.mjs 的 ${v.APP_VERSION_CODE} 对不上——在出这个包的那份代码上跑`);
    return 1;
  }
  const buf = fs.readFileSync(apk);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const size = buf.length;
  const file = path.basename(apk);

  const cfg = loadMirrorConfig(process.env, path.join(HERE, 'mirror-secret.json'), { requireKeys: !a.dryRun });
  cfg.prefix = `${cfg.prefix ? cfg.prefix + '/' : ''}apk`;
  const out = await publish({ cfg, distDir: path.dirname(apk), manifest: { file, sha256, size }, dryRun: a.dryRun });
  const manifest = { code: v.APP_VERSION_CODE, name: v.APP_VERSION_NAME, notes: v.APP_RELEASE_NOTES, sha256, size, url: out.url };
  const manifestKey = `${cfg.prefix}/latest.json`;
  if (a.dryRun) {
    console.log(`（dry-run）将写清单 oss://${cfg.bucket}/${manifestKey}：`);
    console.log(JSON.stringify(manifest, null, 2));
    return 0;
  }
  const r = await checkMirror(out.url, { size }).catch((e) => ({ ok: false, reason: e.message }));
  if (!r.ok) { console.error('安装包匿名下载检查没过：' + r.reason + '（没写清单，服务端不会拿到坏地址）'); return 1; }
  const manifestUrl = await putJson(cfg, manifestKey, manifest);
  console.log(`\n✓ ${file}（${v.APP_VERSION_NAME} / ${v.APP_VERSION_CODE}）已上镜像`);
  console.log(`清单地址（写进服务端 config.json 的 apkMirror）：\n  ${manifestUrl}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(String(e.message || e));
    process.exitCode = 1;
  });
}

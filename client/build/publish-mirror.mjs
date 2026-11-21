#!/usr/bin/env node
//
// 把 dist\latest.json 指向的安装包传到阿里云 OSS 镜像，供客户端「先镜像后中继」下载。
//
// 为什么要镜像：包放在家里主机上，客户端更新要经 cloudflared 隧道回源，而隧道边缘恒落
// lax0x（洛杉矶）——两台都在国内的机器之间，数据跨两趟太平洋（实测 VPS 直连 CF 边缘
// 3.4MB/s，走隧道 181KB/s）。镜像把整条隧道从下载路径里拿掉。
//
// 凭据**不写进仓库**：读环境变量，或 build\mirror-secret.json（已 gitignore，自己创建）：
//   { "endpoint": "oss-cn-hangzhou.aliyuncs.com", "bucket": "xxx",
//     "accessKeyId": "…", "accessKeySecret": "…",
//     "prefix": "bridge-client", "baseUrl": "" }
// 环境变量同名：OSS_ENDPOINT / OSS_BUCKET / OSS_ACCESS_KEY_ID / OSS_ACCESS_KEY_SECRET /
// OSS_PREFIX / OSS_BASE_URL（挂了自定义域名/CDN 就填它，否则用 bucket.endpoint）。
//
// 用法：
//   node build\publish-mirror.mjs            上传 latest.json 里那一版
//   node build\publish-mirror.mjs --check    只校验 latest.json 里的 mirrors 能不能下
//   node build\publish-mirror.mjs --dry-run  只打印将要上传到哪，不动网络
//
// 对象键 = <prefix>/<sha256>/<文件名>：带 sha 是为了不可枚举，也天然做到「同一版
// 覆盖上传也不会串版」。上传后校验 OSS 回的 ETag（单传=md5，分片=md5s 的 md5-N），
// 不用把 200MB 再下回来。
//
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_ROOT = path.resolve(HERE, '..');
const PART_BYTES = 8 * 1024 * 1024;
const PART_WORKERS = 4;
const SINGLE_MAX = 16 * 1024 * 1024;
const TRIES = 3;

// ── 配置 ──────────────────────────────────────────────────────────────────

export function loadMirrorConfig(env = process.env, secretFile = path.join(HERE, 'mirror-secret.json'), { requireKeys = true } = {}) {
  let file = {};
  try { file = JSON.parse(fs.readFileSync(secretFile, 'utf8').replace(/^﻿/, '')); } catch { /* 没有就没有 */ }
  const cfg = {
    endpoint: env.OSS_ENDPOINT || file.endpoint || '',
    bucket: env.OSS_BUCKET || file.bucket || '',
    accessKeyId: env.OSS_ACCESS_KEY_ID || file.accessKeyId || '',
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET || file.accessKeySecret || '',
    prefix: (env.OSS_PREFIX || file.prefix || 'bridge-client').replace(/^\/+|\/+$/g, ''),
    baseUrl: (env.OSS_BASE_URL || file.baseUrl || '').replace(/\/+$/, ''),
  };
  // --dry-run 只要算得出地址就行，还没配密钥也该能看。
  const need = requireKeys ? ['endpoint', 'bucket', 'accessKeyId', 'accessKeySecret'] : ['endpoint', 'bucket'];
  const missing = need.filter((k) => !cfg[k]);
  if (missing.length) {
    const err = new Error(`缺少 OSS 配置：${missing.join(', ')}（填 build\\mirror-secret.json 或设同名环境变量）`);
    err.missing = missing;
    throw err;
  }
  cfg.endpoint = cfg.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  cfg.host = `${cfg.bucket}.${cfg.endpoint}`;
  cfg.publicBase = cfg.baseUrl || `https://${cfg.host}`;
  return cfg;
}

// ── OSS V1 签名 ───────────────────────────────────────────────────────────
//
// Signature = base64(hmac-sha1(secret,
//   VERB \n Content-MD5 \n Content-Type \n Date \n CanonicalizedOSSHeaders CanonicalizedResource))
// CanonicalizedOSSHeaders：全部 x-oss-* 小写、按名排序，每条 "k:v\n"。
// CanonicalizedResource：/bucket/key，带上 uploads / partNumber / uploadId 这些子资源（排序）。

const SUB_RESOURCES = new Set(['uploads', 'uploadId', 'partNumber', 'acl', 'delete']);

export function canonicalString({ method, contentMd5 = '', contentType = '', date, headers = {}, bucket, key, query = {} }) {
  const ossHeaders = Object.entries(headers)
    .map(([k, v]) => [String(k).toLowerCase(), String(v)])
    .filter(([k]) => k.startsWith('x-oss-'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${v}\n`)
    .join('');
  const sub = Object.keys(query)
    .filter((k) => SUB_RESOURCES.has(k))
    .sort()
    .map((k) => (query[k] === '' || query[k] === undefined ? k : `${k}=${query[k]}`))
    .join('&');
  const resource = `/${bucket}/${key}${sub ? `?${sub}` : ''}`;
  return `${method}\n${contentMd5}\n${contentType}\n${date}\n${ossHeaders}${resource}`;
}

export function signature(accessKeySecret, canonical) {
  return createHmac('sha1', accessKeySecret).update(canonical, 'utf8').digest('base64');
}

// ── 一次 OSS 请求 ─────────────────────────────────────────────────────────

function ossRequest(cfg, { method, key, query = {}, headers = {}, body, requestImpl }) {
  const date = new Date().toUTCString();
  const contentMd5 = headers['Content-MD5'] || '';
  const contentType = headers['Content-Type'] || '';
  const canonical = canonicalString({ method, contentMd5, contentType, date, headers, bucket: cfg.bucket, key, query });
  const auth = `OSS ${cfg.accessKeyId}:${signature(cfg.accessKeySecret, canonical)}`;
  const qs = Object.entries(query)
    .map(([k, v]) => (v === '' || v === undefined ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(v)}`))
    .join('&');
  const pathWithQuery = `/${key.split('/').map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
  const opts = {
    method,
    host: cfg.host,
    path: pathWithQuery,
    headers: { ...headers, Date: date, Authorization: auth, Host: cfg.host },
  };
  if (body !== undefined && !opts.headers['Content-Length']) {
    opts.headers['Content-Length'] = Buffer.byteLength(body);
  }
  const request = requestImpl || cfg.requestImpl || https.request;
  return new Promise((resolve, reject) => {
    const req = request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        // 出错时**一定**要带上 OSS 的正文：<Code>AccessDenied/SignatureDoesNotMatch…</Code>
        // 就是排查凭据/权限问题的全部线索，丢掉它等于把报错变成一个裸 403。
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 300) {
          const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] || '';
          return reject(new Error(`OSS ${method} ${key} → ${res.statusCode}${code ? ` ${code}` : ''}${text ? `：${text.slice(0, 300)}` : ''}`));
        }
        resolve({ status: res.statusCode, headers: res.headers, text });
      });
      res.on('error', reject);
    });
    req.setTimeout(120_000, () => req.destroy(new Error('OSS 请求超时')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const md5b64 = (buf) => createHash('md5').update(buf).digest('base64');
const md5hex = (buf) => createHash('md5').update(buf).digest('hex');
const cleanETag = (e) => String(e || '').replace(/"/g, '').toUpperCase();

async function retry(label, fn, log) {
  let lastError;
  for (let i = 1; i <= TRIES; i++) {
    try { return await fn(); } catch (error) {
      lastError = error;
      log(`  ${label} 第 ${i} 次失败：${error.message}`);
      if (i < TRIES) await new Promise((r) => setTimeout(r, 800 * i));
    }
  }
  throw lastError;
}

// ── 上传 ─────────────────────────────────────────────────────────────────

/** 小文件：一次 PUT。返回 OSS 的 ETag（= 内容 md5）。 */
async function putSingle(cfg, key, buf, log, deps) {
  const res = await retry('PUT', () => ossRequest(cfg, {
    method: 'PUT', key, body: buf,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-MD5': md5b64(buf),
      'x-oss-object-acl': 'public-read',     // 桶是私有的也让这个对象可下
      'x-oss-storage-class': 'Standard',
    },
    ...deps,
  }), log);
  const want = md5hex(buf).toUpperCase();
  if (cleanETag(res.headers.etag) !== want) throw new Error(`ETag 不符（${res.headers.etag} ≠ ${want}）`);
  return want;
}

/** 大文件：分片并发上传。返回 OSS 的组合 ETag（md5s 的 md5 + "-" + 片数）。 */
async function putMultipart(cfg, key, file, size, log, deps, onProgress = () => {}) {
  const init = await retry('初始化分片', () => ossRequest(cfg, {
    method: 'POST', key, query: { uploads: '' },
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-oss-object-acl': 'public-read',
    },
    body: '', ...deps,
  }), log);
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(init.text)?.[1];
  if (!uploadId) throw new Error('OSS 没回 UploadId：' + init.text.slice(0, 200));

  const parts = [];
  for (let start = 0; start < size; start += PART_BYTES) {
    parts.push({ number: parts.length + 1, start, end: Math.min(size, start + PART_BYTES) });
  }
  const etags = new Array(parts.length);
  let uploaded = 0;
  let cursor = 0;
  const fh = await fsp.open(file, 'r');
  try {
    const worker = async () => {
      for (;;) {
        const p = parts[cursor++];
        if (!p) return;
        const buf = Buffer.alloc(p.end - p.start);
        await fh.read(buf, 0, buf.length, p.start);
        const res = await retry(`分片 ${p.number}`, () => ossRequest(cfg, {
          method: 'PUT', key, query: { partNumber: String(p.number), uploadId },
          headers: { 'Content-MD5': md5b64(buf) }, body: buf, ...deps,
        }), log);
        const want = md5hex(buf).toUpperCase();
        if (cleanETag(res.headers.etag) !== want) throw new Error(`分片 ${p.number} ETag 不符`);
        etags[p.number - 1] = want;
        uploaded += buf.length;
        onProgress(uploaded, size);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PART_WORKERS, parts.length) }, worker));
  } finally {
    await fh.close().catch(() => {});
  }

  const xml = `<CompleteMultipartUpload>${etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>"${e}"</ETag></Part>`).join('')}</CompleteMultipartUpload>`;
  await retry('合并分片', () => ossRequest(cfg, {
    method: 'POST', key, query: { uploadId },
    headers: { 'Content-Type': 'application/xml', 'Content-MD5': md5b64(Buffer.from(xml)) },
    body: xml, ...deps,
  }), log);
  // 分片对象的 ETag = 各片 md5 拼接后的 md5，大写，后缀 -片数。
  const combined = md5hex(Buffer.concat(etags.map((e) => Buffer.from(e, 'hex')))).toUpperCase();
  return `${combined}-${parts.length}`;
}

/**
 * 显式把对象设成 public-read。
 *
 * **必须单独调一次**：分片上传时把 `x-oss-object-acl` 放在 InitiateMultipartUpload 上
 * OSS 不认，合并出来的对象仍是私有的——表现为传完一切正常、匿名下载 403（2026-07-26 实测）。
 * 单传那条路它认，但这里统一补一次，幂等、也省得两条路行为不一致。
 */
async function putObjectAcl(cfg, key, log, deps) {
  await retry('设置 public-read', () => ossRequest(cfg, {
    method: 'PUT', key, query: { acl: '' },
    headers: { 'x-oss-object-acl': 'public-read' },
    body: '', ...deps,
  }), log);
}

/**
 * 小 JSON 放到固定键上（apk 镜像的 latest.json 这类「地址不变、内容常换」的清单），public-read、不缓存。
 * 与安装包不同，它的键里不带 sha：服务端按固定地址来拉。
 */
export async function putJson(cfg, key, obj, { log = console.log, deps = {} } = {}) {
  const buf = Buffer.from(JSON.stringify(obj, null, 2), 'utf8');
  const res = await retry('PUT JSON', () => ossRequest(cfg, {
    method: 'PUT', key, body: buf,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-MD5': md5b64(buf),
      'Cache-Control': 'no-cache',
      'x-oss-object-acl': 'public-read',
      'x-oss-storage-class': 'Standard',
    },
    ...deps,
  }), log);
  if (cleanETag(res.headers.etag) !== md5hex(buf).toUpperCase()) throw new Error(`ETag 不符（${res.headers.etag}）`);
  return `${cfg.publicBase}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

export function objectKey(cfg, sha256, fileName) {
  return `${cfg.prefix ? `${cfg.prefix}/` : ''}${sha256}/${fileName}`;
}

export async function publish({ cfg, distDir, manifest, log = console.log, deps = {}, dryRun = false }) {
  const file = path.join(distDir, manifest.file);
  const stat = await fsp.stat(file);
  if (manifest.size && stat.size !== manifest.size) {
    throw new Error(`dist 里的包和清单对不上（${stat.size} ≠ ${manifest.size}），先重新出包`);
  }
  const key = objectKey(cfg, manifest.sha256, manifest.file);
  const url = `${cfg.publicBase}/${key.split('/').map(encodeURIComponent).join('/')}`;
  if (dryRun) { log(`（dry-run）将上传 ${manifest.file} → oss://${cfg.bucket}/${key}`); return { key, url, skipped: true }; }

  log(`上传 ${manifest.file}（${(stat.size / 1048576).toFixed(1)}MB）→ oss://${cfg.bucket}/${key}`);
  const t0 = Date.now();
  let etag;
  if (stat.size <= SINGLE_MAX) {
    etag = await putSingle(cfg, key, await fsp.readFile(file), log, deps);
  } else {
    let lastPct = -1;
    etag = await putMultipart(cfg, key, file, stat.size, log, deps, (done, total) => {
      const pct = Math.floor(done / total * 100 / 5) * 5;
      if (pct !== lastPct) { lastPct = pct; log(`  ${pct}%`); }
    });
  }
  const secs = Math.max(0.001, (Date.now() - t0) / 1000);
  log(`完成：${(stat.size / 1024 / secs).toFixed(0)} KB/s，ETag ${etag}`);
  await putObjectAcl(cfg, key, log, deps);

  // 回读一次 HEAD，确认对象真在、长度对——上传成功但桶策略挡下载是常见坑。
  const head = await ossRequest(cfg, { method: 'HEAD', key, ...deps });
  if (Number(head.headers['content-length']) !== stat.size) {
    throw new Error(`HEAD 回的长度不对（${head.headers['content-length']} ≠ ${stat.size}）`);
  }
  return { key, url, etag, size: stat.size, seconds: secs };
}

// ── --check：镜像真的能匿名下吗 ────────────────────────────────────────────

export async function checkMirror(url, expect, { fetchImpl = fetch } = {}) {
  const probe = await fetchImpl(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
  if (!probe.ok) { try { await probe.body?.cancel(); } catch { /* 忽略 */ } return { ok: false, reason: `HTTP ${probe.status}（是不是没设 public-read？）` }; }
  const total = Number(/\/(\d+)\s*$/.exec(probe.headers.get('content-range') || '')?.[1] || probe.headers.get('content-length') || 0);
  const ranged = probe.status === 206;
  try { await probe.body?.cancel(); } catch { /* 忽略 */ }
  if (expect.size && total !== expect.size) return { ok: false, reason: `长度不符（${total} ≠ ${expect.size}）`, ranged, total };
  if (!ranged) return { ok: false, reason: '不支持 Range（客户端只能单流下，会慢很多）', ranged, total };
  return { ok: true, ranged, total };
}

// ── CLI ──────────────────────────────────────────────────────────────────

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const checkOnly = argv.includes('--check');
  // --dist <目录>：make-installer.ps1 -OutDir 出到别处时，从那里读 latest.json 与安装包
  const di = argv.indexOf('--dist');
  const distDir = di >= 0 ? path.resolve(argv[di + 1]) : path.join(CLIENT_ROOT, 'dist');
  const manifestPath = path.join(distDir, 'latest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^﻿/, ''));
  // 功能扩展离线包（pack-modules.mjs 出在 client\dist\modules，清单里各带 file / size / sha256 / mirrors）
  const modulesDir = path.join(CLIENT_ROOT, 'dist', 'modules');
  const modules = Object.entries(manifest.modules && typeof manifest.modules === 'object' ? manifest.modules : {});

  if (checkOnly) {
    const targets = [[manifest.file, manifest], ...modules.map(([, m]) => [m.file, m])];
    let bad = 0, any = 0;
    for (const [file, m] of targets) {
      const mirrors = Array.isArray(m.mirrors) ? m.mirrors : [];
      if (!mirrors.length) { console.log(`${file}：没有镜像，客户端直接走中继`); continue; }
      for (const url of mirrors) {
        any++;
        const r = await checkMirror(url, m).catch((e) => ({ ok: false, reason: e.message }));
        console.log(`${r.ok ? '✓' : '✗'} ${url}${r.ok ? '' : ` —— ${r.reason}`}`);
        if (!r.ok) bad++;
      }
    }
    if (!any) console.log('latest.json 里没有任何镜像，客户端会直接走中继。');
    return bad ? 1 : 0;
  }

  const cfg = loadMirrorConfig(process.env, path.join(HERE, 'mirror-secret.json'), { requireKeys: !dryRun });
  const out = await publish({ cfg, distDir, manifest, dryRun });
  // 功能扩展离线包同样传一份（同一套 {sha256}/{file} 键）
  for (const [id, m] of modules) {
    const r = await publish({ cfg, distDir: modulesDir, manifest: m, dryRun });
    console.log(`功能扩展 ${id}：${r.url}`);
    if (!r.skipped) {
      const c = await checkMirror(r.url, m).catch((e) => ({ ok: false, reason: e.message }));
      console.log(`  匿名可下检查：${c.ok ? '✓' : '✗ ' + c.reason}`);
      if (!c.ok) return 1;
    }
  }
  console.log(`\n镜像地址：${out.url}`);
  console.log('把它（或对应的模板）写进 build\\mirrors.json，下次出包就会进 latest.json：');
  console.log(`  { "mirrors": ["${cfg.publicBase}/${cfg.prefix ? cfg.prefix + '/' : ''}{sha256}/{file}"] }`);
  if (!out.skipped) {
    const r = await checkMirror(out.url, manifest).catch((e) => ({ ok: false, reason: e.message }));
    console.log(`匿名可下检查：${r.ok ? '✓ 通过（支持 Range）' : '✗ ' + r.reason}`);
    if (!r.ok) return 1;
  }
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(String(e.message || e));
    process.exitCode = 1;
  });
}

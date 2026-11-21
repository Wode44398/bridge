//
// publish-mirror.mjs 的测试。起一个本地 mock OSS：**真的按 OSS V1 算法验签**
// （签错就 403）、真的按分片号拼装对象，所以能证明签名串与分片流程是对的。
//
// 跑：node build\publish-mirror.test.mjs
//
import assert from 'node:assert';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { canonicalString, signature, loadMirrorConfig, objectKey, publish, checkMirror } from './publish-mirror.mjs';

const KEY_ID = 'testkeyid';
const KEY_SECRET = 'testkeysecret';
const BUCKET = 'test-bucket';

// ── mock OSS ─────────────────────────────────────────────────────────────
function startOss() {
  const objects = new Map();          // key -> { body, acl, etag }
  const uploads = new Map();          // uploadId -> { key, parts: Map<n, Buffer>, acl }
  const seen = { authFailures: 0, parts: 0, single: 0, aclCalls: 0 };
  let nextUpload = 1;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const u = new URL(req.url, 'http://x');
      const key = decodeURIComponent(u.pathname.slice(1));
      const query = {};
      for (const [k, v] of u.searchParams) query[k] = v;

      // —— 真验签 ——
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) headers[k.toLowerCase()] = v;
      const canonical = canonicalString({
        method: req.method,
        contentMd5: headers['content-md5'] || '',
        contentType: headers['content-type'] || '',
        date: headers.date,
        headers,
        bucket: BUCKET,
        key,
        query,
      });
      const want = `OSS ${KEY_ID}:${signature(KEY_SECRET, canonical)}`;
      if (headers.authorization !== want) {
        seen.authFailures += 1;
        res.writeHead(403, { 'Content-Type': 'application/xml' });
        return res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      }
      // Content-MD5 也真校验：写错 body 要能被发现。
      if (headers['content-md5'] && createHash('md5').update(body).digest('base64') !== headers['content-md5']) {
        res.writeHead(400, { 'Content-Type': 'application/xml' });
        return res.end('<Error><Code>InvalidDigest</Code></Error>');
      }

      const md5hex = (b) => createHash('md5').update(b).digest('hex').toUpperCase();

      if (req.method === 'PUT' && 'acl' in query) {
        const o = objects.get(key);
        if (!o) { res.writeHead(404); return res.end(); }
        o.acl = headers['x-oss-object-acl'] || 'private';
        seen.aclCalls += 1;
        res.writeHead(200);
        return res.end();
      }
      if (req.method === 'POST' && 'uploads' in query) {
        const id = 'up-' + (nextUpload++);
        // 真 OSS **不认** InitiateMultipartUpload 上的 x-oss-object-acl（2026-07-26 实测：
        // 传完匿名下载 403）。mock 照这个行为来，否则测试会放过「忘了单独设 ACL」。
        uploads.set(id, { key, parts: new Map(), acl: 'private' });
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (req.method === 'PUT' && query.partNumber && query.uploadId) {
        const up = uploads.get(query.uploadId);
        if (!up) { res.writeHead(404); return res.end(); }
        up.parts.set(Number(query.partNumber), body);
        seen.parts += 1;
        res.writeHead(200, { ETag: `"${md5hex(body)}"` });
        return res.end();
      }
      if (req.method === 'POST' && query.uploadId) {
        const up = uploads.get(query.uploadId);
        if (!up) { res.writeHead(404); return res.end(); }
        const order = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        const assembled = Buffer.concat(order.map((n) => up.parts.get(n)));
        objects.set(up.key, { body: assembled, acl: up.acl, etag: md5hex(assembled) });
        res.writeHead(200, { 'Content-Type': 'application/xml' });
        return res.end('<CompleteMultipartUploadResult/>');
      }
      if (req.method === 'PUT') {
        seen.single += 1;
        objects.set(key, { body, acl: headers['x-oss-object-acl'] || 'private', etag: md5hex(body) });
        res.writeHead(200, { ETag: `"${md5hex(body)}"` });
        return res.end();
      }
      if (req.method === 'HEAD') {
        const o = objects.get(key);
        if (!o) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Length': o.body.length, ETag: `"${o.etag}"` });
        return res.end();
      }
      res.writeHead(405);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      objects, seen,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

// 客户端匿名下载面（checkMirror 用）：只认 public-read，且支持 Range。
function startPublicFace(objects, { supportRange = true, publicOnly = true } = {}) {
  const server = http.createServer((req, res) => {
    const key = decodeURIComponent(new URL(req.url, 'http://x').pathname.slice(1));
    const o = objects.get(key);
    if (!o) { res.writeHead(404); return res.end(); }
    if (publicOnly && o.acl !== 'public-read') { res.writeHead(403); return res.end(); }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m && supportRange) {
      const s = Number(m[1]); const e = m[2] ? Math.min(o.body.length - 1, Number(m[2])) : o.body.length - 1;
      res.writeHead(206, { 'Content-Length': e - s + 1, 'Content-Range': `bytes ${s}-${e}/${o.body.length}` });
      return res.end(o.body.subarray(s, e + 1));
    }
    res.writeHead(200, { 'Content-Length': o.body.length });
    res.end(o.body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

// mock 是 http 的，把 https.request 换成 http.request 即可（签名逻辑与协议无关）。
const httpDeps = (port) => ({ requestImpl: (opts, cb) => http.request({ ...opts, host: '127.0.0.1', port }, cb) });

const quiet = () => {};

async function withTmp(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bridge-mirror-'));
  try { return await fn(dir); } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

function makeManifest(dir, bytes) {
  const file = 'bridge-client-setup-2026.07.26.1200.exe';
  fs.writeFileSync(path.join(dir, file), bytes);
  return {
    version: '2026.07.26.1200', file, size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

async function run() {
  // ── 1. 签名串按 OSS 文档拼：x-oss-* 排序 + 子资源进 CanonicalizedResource ──
  {
    const c = canonicalString({
      method: 'PUT', contentMd5: 'MD5==', contentType: 'application/octet-stream',
      date: 'Thu, 17 Nov 2005 18:49:58 GMT',
      headers: { 'X-OSS-Meta-Zoo': 'z', 'x-oss-object-acl': 'public-read', 'Content-Type': 'application/octet-stream' },
      bucket: 'b', key: 'a/b.exe', query: { partNumber: '2', uploadId: 'u1', 'response-content-type': 'x' },
    });
    assert.equal(c,
      'PUT\nMD5==\napplication/octet-stream\nThu, 17 Nov 2005 18:49:58 GMT\n'
      + 'x-oss-meta-zoo:z\nx-oss-object-acl:public-read\n'
      + '/b/a/b.exe?partNumber=2&uploadId=u1');
    // 非子资源的普通 query 不进签名串
    assert.ok(!c.includes('response-content-type'));
    assert.equal(signature('secret', c), createHmac('sha1', 'secret').update(c, 'utf8').digest('base64'));
    console.log('  ✓ 签名串：x-oss-* 排序、子资源入串、普通 query 不入串');
  }

  // ── 2. 配置：缺项要说人话；环境变量能覆盖文件 ──────────────────────────────
  {
    assert.throws(() => loadMirrorConfig({}, '/nope.json'), /缺少 OSS 配置/);
    const cfg = loadMirrorConfig({
      OSS_ENDPOINT: 'https://oss-cn-hangzhou.aliyuncs.com/', OSS_BUCKET: 'b',
      OSS_ACCESS_KEY_ID: 'k', OSS_ACCESS_KEY_SECRET: 's', OSS_PREFIX: '/pre/',
    }, '/nope.json');
    assert.equal(cfg.endpoint, 'oss-cn-hangzhou.aliyuncs.com', 'endpoint 要去掉协议和尾斜杠');
    assert.equal(cfg.prefix, 'pre');
    assert.equal(cfg.publicBase, 'https://b.oss-cn-hangzhou.aliyuncs.com');
    assert.equal(objectKey(cfg, 'abc123', 'x.exe'), 'pre/abc123/x.exe', '对象键要带 sha 段');
    console.log('  ✓ 配置解析与对象键');
  }

  // ── 3. 小包：单次 PUT，内容一致、ACL public-read ────────────────────────────
  await withTmp(async (dir) => {
    const oss = await startOss();
    const bytes = randomBytes(1024 * 64);
    const manifest = makeManifest(dir, bytes);
    const cfg = loadMirrorConfig({
      OSS_ENDPOINT: `127.0.0.1:${oss.port}`, OSS_BUCKET: BUCKET,
      OSS_ACCESS_KEY_ID: KEY_ID, OSS_ACCESS_KEY_SECRET: KEY_SECRET,
    }, '/nope.json');
    const out = await publish({ cfg, distDir: dir, manifest, log: quiet, deps: httpDeps(oss.port) });
    const stored = oss.objects.get(out.key);
    assert.ok(stored, '对象要真的落在 mock 上');
    assert.deepEqual(stored.body, bytes, '内容必须逐字节一致');
    assert.equal(stored.acl, 'public-read', '桶可能是私有的，对象必须显式 public-read');
    assert.equal(oss.seen.authFailures, 0, '不许有验签失败');
    assert.equal(oss.seen.single, 1);
    await oss.close();
    console.log('  ✓ 小包单传：验签通过、内容一致、public-read');
  });

  // ── 4. 大包：分片并发上传后按序合并，内容一致 ───────────────────────────────
  await withTmp(async (dir) => {
    const oss = await startOss();
    const bytes = randomBytes(20 * 1024 * 1024 + 777);      // 超过 16MB → 走分片
    const manifest = makeManifest(dir, bytes);
    const cfg = loadMirrorConfig({
      OSS_ENDPOINT: `127.0.0.1:${oss.port}`, OSS_BUCKET: BUCKET,
      OSS_ACCESS_KEY_ID: KEY_ID, OSS_ACCESS_KEY_SECRET: KEY_SECRET, OSS_PREFIX: 'bridge-client',
    }, '/nope.json');
    const out = await publish({ cfg, distDir: dir, manifest, log: quiet, deps: httpDeps(oss.port) });
    const stored = oss.objects.get(out.key);
    assert.deepEqual(stored.body, bytes, '分片拼回来必须与原文件逐字节一致');
    assert.equal(oss.seen.parts, 3, '20MB+ 应切成 3 片（8MB/片）');
    assert.equal(oss.seen.single, 0, '大包不该走单传');
    // 分片路径最容易漏的一步：合并完必须单独把对象设成 public-read，否则匿名下载 403。
    assert.equal(oss.seen.aclCalls, 1, '合并后要显式设一次 ACL');
    assert.equal(stored.acl, 'public-read', '分片上传的对象也必须是 public-read');
    assert.match(out.etag, /^[0-9A-F]{32}-3$/, '组合 ETag 形如 <md5>-<片数>');
    assert.equal(oss.seen.authFailures, 0);
    await oss.close();
    console.log('  ✓ 大包分片：3 片并发、合并后内容一致、组合 ETag 正确');
  });

  // ── 5. 密钥错 → 403，而且不会把坏对象留在桶里 ──────────────────────────────
  await withTmp(async (dir) => {
    const oss = await startOss();
    const manifest = makeManifest(dir, randomBytes(2048));
    const cfg = loadMirrorConfig({
      OSS_ENDPOINT: `127.0.0.1:${oss.port}`, OSS_BUCKET: BUCKET,
      OSS_ACCESS_KEY_ID: KEY_ID, OSS_ACCESS_KEY_SECRET: 'wrong-secret',
    }, '/nope.json');
    await assert.rejects(publish({ cfg, distDir: dir, manifest, log: quiet, deps: httpDeps(oss.port) }), /403.*SignatureDoesNotMatch/s);
    assert.equal(oss.objects.size, 0);
    await oss.close();
    console.log('  ✓ 密钥错：403 且桶里没留东西');
  });

  // ── 6. dist 里的包和清单对不上 → 直接拒绝上传 ──────────────────────────────
  await withTmp(async (dir) => {
    const oss = await startOss();
    const manifest = makeManifest(dir, randomBytes(4096));
    manifest.size = 999;                                    // 清单说 999，盘上不是
    const cfg = loadMirrorConfig({
      OSS_ENDPOINT: `127.0.0.1:${oss.port}`, OSS_BUCKET: BUCKET,
      OSS_ACCESS_KEY_ID: KEY_ID, OSS_ACCESS_KEY_SECRET: KEY_SECRET,
    }, '/nope.json');
    await assert.rejects(publish({ cfg, distDir: dir, manifest, log: quiet, deps: httpDeps(oss.port) }), /对不上/);
    assert.equal(oss.objects.size, 0);
    await oss.close();
    console.log('  ✓ 包与清单不符：拒绝上传');
  });

  // ── 7. --check：能匿名下且支持 Range 才算过 ────────────────────────────────
  await withTmp(async (dir) => {
    const oss = await startOss();
    const bytes = randomBytes(1024 * 32);
    const manifest = makeManifest(dir, bytes);
    const cfg = loadMirrorConfig({
      OSS_ENDPOINT: `127.0.0.1:${oss.port}`, OSS_BUCKET: BUCKET,
      OSS_ACCESS_KEY_ID: KEY_ID, OSS_ACCESS_KEY_SECRET: KEY_SECRET,
    }, '/nope.json');
    const out = await publish({ cfg, distDir: dir, manifest, log: quiet, deps: httpDeps(oss.port) });

    const good = await startPublicFace(oss.objects);
    assert.deepEqual(await checkMirror(`${good.base}/${out.key}`, manifest), { ok: true, ranged: true, total: bytes.length });
    await good.close();

    const noRange = await startPublicFace(oss.objects, { supportRange: false });
    assert.match((await checkMirror(`${noRange.base}/${out.key}`, manifest)).reason, /不支持 Range/);
    await noRange.close();

    const wrongSize = await startPublicFace(new Map([[out.key, { body: Buffer.alloc(5), acl: 'public-read' }]]));
    assert.match((await checkMirror(`${wrongSize.base}/${out.key}`, manifest)).reason, /长度不符/);
    await wrongSize.close();

    const missing = await startPublicFace(new Map());
    assert.match((await checkMirror(`${missing.base}/${out.key}`, manifest)).reason, /HTTP 404/);
    await missing.close();

    await oss.close();
    console.log('  ✓ --check：可下/无 Range/长度不符/404 四种都判得对');
  });

  console.log('\npublish-mirror: 全部通过');
}

run().catch((e) => { console.error(e); process.exit(1); });

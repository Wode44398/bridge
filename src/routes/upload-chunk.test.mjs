// 追加写的半段不能混进重传的正文，验证最终落盘字节而不只看状态码。
// 起一个只监听 127.0.0.1 的临时 http 服务直接打路由（快照身份，uploads 落在临时目录）；断线用裸 socket
// 发一半请求体再掐掉，模拟浏览器网络栈把同一个 POST 从头重放。测完关掉、删目录。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { registerUploadRoutes } from './upload.mjs';
import { handleUpload } from './file-core.mjs';
import { appendPart } from '../runtime/append-part.mjs';
import { Readable } from 'node:stream';

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-upchunk-'));
  const uploads = path.join(dir, '.bridge', 'uploads');
  fs.mkdirSync(uploads, { recursive: true });
  const routes = new Map();
  const router = { on: (method, p, handler) => routes.set(method + ' ' + p, handler) };
  const identify = (req) => req.headers['x-read-only']
    ? { kind: 'share', dir, token: 'share' }
    : { kind: 'snap', dir, token: 'upchunk-test' };
  registerUploadRoutes(router, { authOk: () => true, identify });
  router.on('POST', '/api/files/upload', (req, res, url) => handleUpload(req, res, url, identify));
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const h = routes.get(req.method + ' ' + url.pathname);
    if (!h) { res.writeHead(404); res.end(); return; }
    Promise.resolve(h(req, res, url)).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    await fn({ uploads, port, dir, base: 'http://127.0.0.1:' + port });
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

// 裸 socket 发 POST：cut = 只发前 cut 字节；hold = 发完先挂着（返回 kill），否则稍后掐断
function post(port, q, body, { cut = null, hold = false } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    s.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    s.on('error', () => {});
    s.on('close', () => {
      const t = buf.toString('latin1');
      const i = t.indexOf('\r\n\r\n');
      let data = i >= 0 ? buf.subarray(i + 4) : Buffer.alloc(0);
      if (/transfer-encoding: chunked/i.test(t.slice(0, i))) {
        // 分块长度以字节计，中文文件名不能按字符截断。
        const chunks = [];
        while (data.length) {
          const j = data.indexOf('\r\n');
          const n = parseInt(data.subarray(0, j).toString('ascii'), 16);
          if (j < 0 || !n) break;
          chunks.push(data.subarray(j + 2, j + 2 + n));
          data = data.subarray(j + 4 + n);
        }
        data = Buffer.concat(chunks);
      }
      const text = data.toString();
      let json = null; try { json = JSON.parse(text); } catch {}
      resolve({ status: Number((/^HTTP\/1\.1 (\d+)/.exec(t) || [])[1] || 0), json, text });
    });
    s.write(`POST /api/upload-chunk?${q} HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
    if (cut == null) { s.write(body); return; }
    s.write(body.subarray(0, cut), () => {
      if (hold) resolve({ kill: () => s.destroy() });
      else setTimeout(() => s.destroy(), 150);
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;
const file = randomBytes(3 * MB + 4321);
const landed = (r) => fs.readFileSync(r.json.path);
const parts = (uploads) => fs.readdirSync(uploads).filter((n) => n.startsWith('.part-'));

test('旧版无偏移上传和单块直接转正保留百分号、加号及字面转义字符', () => withServer(async ({ base, dir }) => {
  const folder = 'A+B 100%';
  fs.mkdirSync(path.join(dir, folder));
  const send = async (query, name) => {
    const r = await fetch(base + '/api/files/upload?' + query + '&path=' + encodeURIComponent(folder)
      + '&name=' + encodeURIComponent(name), { method: 'POST', body: 'abc' });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, name });
    assert.equal(fs.readFileSync(path.join(dir, folder, name), 'utf8'), 'abc');
  };
  await Promise.all([
    send('id=legacy01&last=1', '旧版 100%+%20.txt'),
    send('id=finish01&off=0&len=3&fin=1&size=3', '单块 100%+%20.txt'),
  ]);
}));

test('老客户端（不带 at）：单段请求中途断线、整包重放 → 落盘与原文件一致', () => withServer(async ({ uploads, port }) => {
  const q = 'id=replay01&last=1&name=clip.mp4';
  await post(port, q, file, { cut: 45 * 64 * 1024 });
  await sleep(100);
  const r = await post(port, q, file);
  assert.equal(r.status, 200);
  assert.ok(landed(r).equals(file), `落盘 ${landed(r).length}，期望 ${file.length}`);
  assert.deepEqual(parts(uploads), []);
}));

test('重放先到、旧请求还挂着：新请求顶替旧的，不交错写', () => withServer(async ({ port }) => {
  const q = 'id=overlap01&last=1&name=clip.mp4&at=0&size=' + file.length;
  const h = await post(port, q, file, { cut: MB, hold: true });
  await sleep(80);
  const p = post(port, q, file);
  await sleep(80); h.kill();
  const r = await p;
  assert.equal(r.status, 200);
  assert.ok(landed(r).equals(file));
}));

test('多段：中间段断线重放、同段回执丢了重发（带 at）→ 不写重', () => withServer(async ({ port }) => {
  const seg = MB, n = Math.ceil(file.length / seg);
  const q = (k) => `id=multi01&last=${k === n - 1 ? 1 : 0}&at=${k * seg}${k === n - 1 ? '&size=' + file.length : ''}&name=a.bin`;
  let r;
  for (let k = 0; k < n; k++) {
    const piece = file.subarray(k * seg, (k + 1) * seg);
    if (k === 1) { await post(port, q(k), piece, { cut: 300000 }); await sleep(100); }
    r = await post(port, q(k), piece);
    if (k === 2) r = await post(port, q(k), piece);   // 同段重发
  }
  assert.equal(r.status, 200);
  assert.ok(landed(r).equals(file));
}));

test('末段落成后重放拿回同一结果；缺段 409 + have；总长不符 409 且不落文件', () => withServer(async ({ uploads, port }) => {
  const small = randomBytes(5000);
  const q = 'id=dupe001&last=1&at=0&size=' + small.length + '&name=s.bin';
  const r1 = await post(port, q, small), r2 = await post(port, q, small);
  assert.equal(r1.status, 200); assert.equal(r2.status, 200);
  assert.equal(r1.json.path, r2.json.path);
  assert.equal(fs.readdirSync(uploads).filter((x) => x.endsWith('-s.bin')).length, 1);

  await post(port, 'id=gap0001&last=0&at=0&name=g.bin', small);
  const g = await post(port, `id=gap0001&last=1&at=${small.length * 2}&size=${small.length * 3}&name=g.bin`, small);
  assert.equal(g.status, 409); assert.deepEqual(g.json, { error: 'gap', have: small.length });

  const bad = await post(port, `id=bad0001&last=1&at=0&size=${small.length + 1}&name=bad.bin`, small);
  assert.equal(bad.status, 409); assert.equal(bad.json.error, 'size mismatch');
  assert.equal(fs.readdirSync(uploads).filter((x) => x.endsWith('-bad.bin') || x === '.part-bad0001').length, 0);

  assert.equal((await post(port, 'id=badat01&last=1&at=-1&name=x', small)).status, 400);
}));

test('末段回执和改名在同一个临界区；同 id 同时完成只落一份，不同目标不复用结果', () => withServer(async ({ port, uploads }) => {
  const q = 'id=twice01&last=1&at=0&size=2048&name=' + encodeURIComponent('样片 100%.mov');
  const b = file.subarray(0, 2048);
  const results = await Promise.all([post(port, q, b), post(port, q, b)]);
  const ok = results.filter((r) => r.status === 200);
  assert.ok(ok.length >= 1);
  for (const r of ok) {
    assert.equal(r.json.name, '样片 100%.mov');
    assert.deepEqual(r.json, ok[0].json);
    assert.deepEqual(landed(r), b);
  }
  assert.equal((await post(port, q + 'x', b)).status, 409);
  assert.equal((await post(port, 'id=twice01&at=0&last=0', b)).status, 409);
  assert.equal(fs.readdirSync(uploads).length, 1);
}));

test('手机取文件可以发空末段；挂载文件夹保留字面百分号与目录', () => withServer(async ({ port, uploads }) => {
  const b = Buffer.from('已经发完');
  assert.equal((await post(port, 'id=phone01&last=0&at=0', b)).status, 200);
  const r = await post(port, 'id=phone01&last=1&name=a.txt&at=' + b.length + '&size=' + b.length, Buffer.alloc(0));
  assert.deepEqual(landed(r), b);
  fs.mkdirSync(path.join(uploads, 'dataset'));
  const rel = '照片/100%/a%20b.jpg';
  const f = await post(port, 'id=folder01&last=1&name=a.jpg&at=0&size=' + b.length + '&fdir=dataset&frel=' + encodeURIComponent(rel), b);
  assert.equal(f.json.path, path.join(uploads, 'dataset', rel));
  assert.deepEqual(landed(f), b);
}));

test('笔记插图重放、同名避让、工作空间按偏移写兼容，分享身份不可上传', () => withServer(async ({ dir, base }) => {
  const name = '100% 完整.jpg';
  fs.writeFileSync(path.join(dir, name), 'old');
  const send = (q, body, headers) => fetch(base + '/api/files/upload?name=' + encodeURIComponent(name) + '&' + q, { method: 'POST', body, headers });
  const first = 'id=inline01&at=0&last=0';
  const end = 'id=inline01&at=3&last=1&size=6';
  assert.equal((await send(first, 'abc')).status, 200);
  assert.equal((await send(first, 'abc')).status, 200);
  const f = await (await send(end, 'def')).json();
  assert.deepEqual(f, { ok: true, name: '100% 完整 (1).jpg' });
  assert.deepEqual(await (await send(end, 'def')).json(), f);
  assert.equal(fs.readFileSync(path.join(dir, f.name), 'utf8'), 'abcdef');
  assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), 'old');
  assert.equal((await send('id=offset01&off=3&len=3', 'bar')).status, 200);
  assert.equal((await send('id=offset01&off=0&len=3', 'foo')).status, 200);
  const other = await (await send('id=offset01&commit=1&size=6', '')).json();
  assert.equal(other.name, '100% 完整 (2).jpg');
  assert.equal(fs.readFileSync(path.join(dir, other.name), 'utf8'), 'foobar');
  const headers = { 'x-read-only': '1' };
  assert.equal((await send(end, 'def', headers)).status, 401);
  assert.equal((await fetch(base + '/api/upload-chunk?' + end, { method: 'POST', body: 'def', headers })).status, 401);
}));

test('无效起点和错误长度被拒绝，已知或未知长度超限都不转正', () => withServer(async ({ port, uploads }) => {
  for (const param of ['at=', 'size=1.5', 'at=1e2', 'at=NaN', 'at=9007199254740992']) {
    assert.equal((await post(port, 'id=badnum01&last=1&' + param, Buffer.from('x'))).status, 400);
  }
  for (const headers of [{ 'content-length': '5' }, {}]) {
    const part = path.join(uploads, '.part-limit01');
    const req = Object.assign(Readable.from([Buffer.from('123'), Buffer.from('45')]), { headers });
    const result = await appendPart(req, { part, at: 0, size: 5, max: 4, last: true }, () => assert.fail('不能转正'));
    assert.equal(result.code, 413);
    assert.equal(fs.existsSync(part), false);
  }
}));

test('迟到的旧段、旧段再断线与异常重叠都不能破坏已确认的后续段', () => withServer(async ({ port, uploads }) => {
  const q = (at) => 'id=later001&last=0&name=x.bin&at=' + at;
  const a = file.subarray(0, MB), b = file.subarray(MB, 2 * MB), c = file.subarray(2 * MB);
  assert.equal((await post(port, q(0), a)).status, 200);
  assert.equal((await post(port, q(MB), b)).status, 200);
  assert.equal((await post(port, q(0), a)).status, 200);
  await post(port, q(0), a, { cut: 10000 });
  assert.equal((await post(port, q(2 * MB - 1), c)).status, 409);
  assert.equal(fs.statSync(path.join(uploads, '.part-later001')).size, 2 * MB);
  const end = 'id=later001&last=1&name=x.bin&at=' + (2 * MB) + '&size=' + file.length;
  const h = await post(port, end, c, { cut: 128, hold: true });
  try {
    await sleep(60);
    assert.equal((await post(port, q(0), a)).status, 409);
    const final = await post(port, end, c);
    assert.ok(landed(final).equals(file));
  } finally { h.kill(); }
}));

test('经代理改为分块传输仍能重放，批传其他文件不挤掉前一份回执', () => withServer(async ({ base, port, uploads }) => {
  const prefix = 'id=batch001&name=part.bin&';
  const first = prefix + 'at=0&last=0', end = prefix + 'at=3&last=1&size=6';
  const stream = (q, value) => fetch(base + '/api/upload-chunk?' + q, { method: 'POST', body: Readable.from([Buffer.from(value)]), duplex: 'half' });
  assert.equal((await post(port, first, Buffer.from('abc'))).status, 200);
  assert.equal((await stream(first, 'abc')).status, 200);
  const r = await post(port, end, Buffer.from('def'));
  assert.equal(r.status, 200);
  for (let i = 0; i < 205; i++) {
    const req = Object.assign(Readable.from([Buffer.from('x')]), { headers: {} });
    const part = path.join(uploads, '.part-other' + i);
    const other = await appendPart(req, { part, max: 8, at: 0, size: 1, last: true }, () => ({ ok: true }));
    assert.equal(other.code, 200);
  }
  const retry = await stream(end, 'def');
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), r.json);
  assert.equal(landed(r).toString(), 'abcdef');
  assert.equal((await stream(end, 'defg')).status, 409);
}));

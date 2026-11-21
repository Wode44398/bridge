'use strict';
//
// 更新下载器测试。起一个真 HTTP 服务器复刻中继 streamClientInstaller 的 Range 语义，
// 再故意制造：分块中途断流、恒 429、以及「对端把 Range 吞了」三种坏情况。
//
// 跑：node desktop/update-download.test.cjs
//
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { downloadInstaller, probeRange, fileSha256, maskUrl } = require('./update-download.cjs');

const SIZE = 5 * 1024 * 1024 + 12345;          // 故意不是整块的整数倍
const CHUNK = 512 * 1024;                       // 测试里用小块，跑得快
const PAYLOAD = crypto.randomBytes(SIZE);
const SHA = crypto.createHash('sha256').update(PAYLOAD).digest('hex');

// 服务器：mode 决定坏法。counts 记录收到的请求，用来断言并发/重试真的发生了。
function startServer(mode = 'ok', delayMs = 0) {
  const counts = { range: 0, plain: 0, aborted: 0, maxConcurrent: 0, live: 0 };
  let killed = 0;
  const server = http.createServer(async (req, res) => {
    // 并发峰值必须在「请求刚到」时数：放到延迟之后数会恒等于 1——同一 timer 阶段里
    // 每个回调 res.end() 之后的 close 事件会在下一个回调跑之前就把计数减回去。
    counts.live += 1;
    counts.maxConcurrent = Math.max(counts.maxConcurrent, counts.live);
    res.on('close', () => { counts.live -= 1; });
    // 本地环回下响应快到测不出重叠；给一点延迟，请求才会真的在服务端叠起来。
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    // redirect：像 GitHub Release，下载地址先 302 到签名地址（相对 Location 也要认）。
    // longredirect：跳 7 次才到——超过分块下载的跳转上限，该回落单流（fetch 自己跟得过去）。
    const p = new URL(req.url, 'http://x').pathname;
    if (mode === 'redirect' && p === '/client/download') {
      counts.redirects = (counts.redirects || 0) + 1;
      res.writeHead(302, { Location: '/asset?sig=abc' });
      return res.end();
    }
    if (mode === 'longredirect' && p !== '/asset') {
      const n = p === '/client/download' ? 0 : Number(p.slice(2));
      res.writeHead(302, { Location: n < 7 ? `/h${n + 1}` : '/asset' });
      return res.end();
    }
    const m = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range || ''));
    if (!m || mode === 'norange') {
      counts.plain += 1;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': SIZE, 'Accept-Ranges': 'bytes' });
      return res.end(PAYLOAD);
    }
    counts.range += 1;
    const start = m[1] ? Number(m[1]) : 0;
    const end = m[2] ? Math.min(SIZE - 1, Number(m[2])) : SIZE - 1;
    if (start >= SIZE || end < start) { res.writeHead(416, { 'Content-Range': `bytes */${SIZE}` }); return res.end(); }
    const body = PAYLOAD.subarray(start, end + 1);
    // 前两个大块请求写一半就掐——模拟隧道抖断，验证重试后内容仍然正确。
    if (mode === 'flaky' && body.length > 1024 && killed < 2) {
      killed += 1;
      counts.aborted += 1;
      res.writeHead(206, {
        'Content-Length': body.length, 'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${SIZE}`,
      });
      res.write(body.subarray(0, Math.floor(body.length / 2)));
      return res.destroy();
    }
    // dead：探针（1 字节）照常放行，真正的分块一律 429——模拟「服务在，但拉不动」。
    if (mode === 'dead' && !(start === 0 && end === 0)) { res.writeHead(429); return res.end(); }
    // rotten：长度对得上但内容是错的（镜像上放着别的包）——必须被 sha 拦下。
    if (mode === 'rotten') {
      const bad = Buffer.alloc(end - start + 1, 0x5a);
      res.writeHead(206, {
        'Content-Length': bad.length, 'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${SIZE}`,
      });
      return res.end(bad);
    }
    // stale：长度就不对（镜像上还是上一版）——该在下载前就被挡掉。
    if (mode === 'stale') {
      const short = PAYLOAD.subarray(0, Math.max(0, Math.min(end, SIZE - 4096) - start + 1));
      res.writeHead(206, {
        'Content-Length': short.length, 'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${start + short.length - 1}/${SIZE - 4096}`,
      });
      return res.end(short);
    }
    res.writeHead(206, {
      'Content-Type': 'application/octet-stream', 'Content-Length': body.length,
      'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${SIZE}`,
    });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/client/download`,
      counts,
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

const LATEST = { version: '2026.07.26.0000', size: SIZE, sha256: SHA };

async function withTmp(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bridge-upd-'));
  try { return await fn(path.join(dir, 'setup.exe.partial')); }
  finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function run() {
  // ── 1. 正常路径：分块并发下完，内容与 sha 都对，且确实开了多路 ──────────────
  await withTmp(async (partial) => {
    const srv = await startServer('ok', 40);
    let maxSeen = 0;
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4,
      onProgress: (n) => { maxSeen = Math.max(maxSeen, n); },
    });
    assert.equal(out.ranged, true, '应走分块');
    assert.equal(out.total, SIZE);
    assert.equal((await fsp.stat(partial)).size, SIZE, '落盘大小要等于总长');
    assert.equal(await fileSha256(partial), SHA, '内容必须逐字节一致');
    assert.ok(srv.counts.maxConcurrent > 1, `应该真的并发，实际峰值 ${srv.counts.maxConcurrent}`);
    assert.ok(maxSeen <= SIZE, '进度不能超过总长');
    await srv.close();
    console.log(`  ✓ 分块下载完整（峰值并发 ${srv.counts.maxConcurrent} 路，${srv.counts.range} 个 range 请求）`);
  });

  // ── 2. 探针 ────────────────────────────────────────────────────────────────
  await (async () => {
    const ok = await startServer('ok');
    assert.deepEqual(await probeRange(ok.url, 0), { ranged: true, total: SIZE }, '206 探针要认出可分块并拿到总长');
    await ok.close();
    const no = await startServer('norange');
    const p = await probeRange(no.url, 0);
    assert.equal(p.ranged, false, '对端吞 Range 时探针必须报 false');
    assert.equal(p.total, SIZE, '退回 content-length 拿总长');
    await no.close();
    console.log('  ✓ 探针区分 206 / 200');
  })();

  // ── 3. 中途断流：重试后内容依旧正确（不能把半截数据留在文件里）──────────────
  await withTmp(async (partial) => {
    const srv = await startServer('flaky');
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4,
      retryDelayMs: 1, onProgress: () => {},
    });
    assert.equal(out.ranged, true);
    assert.ok(srv.counts.aborted >= 2, '测试本身要真的掐过流');
    assert.equal(await fileSha256(partial), SHA, '重试补下来的分块必须逐字节正确');
    await srv.close();
    console.log(`  ✓ 断流 ${srv.counts.aborted} 次后自愈，sha 仍然对`);
  });

  // ── 4. 断点续传：先下崩，再续，只补没下完的块 ───────────────────────────────
  await withTmp(async (partial) => {
    const dead = await startServer('dead');
    await assert.rejects(
      downloadInstaller({ url: dead.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 2, tries: 1, retryDelayMs: 1, onProgress: () => {} }),
      /分块响应 429/,
    );
    await dead.close();
    // 全挂时不该留下假的"已完成"记录
    assert.equal(fs.existsSync(partial), true, '分块模式要保留 .partial 供续传');

    // 手工伪造「前 3 块已下好」的进度：写入真实数据 + 计划文件
    const fh = await fsp.open(partial, 'r+');
    await fh.truncate(SIZE);
    await fh.write(PAYLOAD.subarray(0, CHUNK * 3), 0, CHUNK * 3, 0);
    await fh.close();
    await fsp.writeFile(`${partial}.json`, JSON.stringify({
      version: LATEST.version, size: SIZE, sha256: SHA, chunkBytes: CHUNK, done: [0, 1, 2],
    }));

    const srv = await startServer('ok');
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.resumedBytes, CHUNK * 3, '应认出 3 块已有');
    const totalChunks = Math.ceil(SIZE / CHUNK);
    assert.equal(srv.counts.range, totalChunks - 3 + 1, '只该重下缺的块（+1 是探针）');
    assert.equal(await fileSha256(partial), SHA, '续传后整体 sha 要对');
    await srv.close();
    console.log(`  ✓ 续传只补 ${totalChunks - 3}/${totalChunks} 块`);
  });

  // ── 5. 计划文件对不上（换了版本）→ 推倒重来，绝不续一个别的版本 ─────────────
  await withTmp(async (partial) => {
    await fsp.writeFile(partial, Buffer.alloc(CHUNK * 2, 0xff));
    await fsp.writeFile(`${partial}.json`, JSON.stringify({
      version: '2026.01.01.0000', size: SIZE, sha256: 'deadbeef', chunkBytes: CHUNK, done: [0, 1],
    }));
    const srv = await startServer('ok');
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.resumedBytes, 0, '版本对不上不许续传');
    assert.equal(await fileSha256(partial), SHA);
    await srv.close();
    console.log('  ✓ 计划文件不匹配时推倒重来');
  });

  // ── 6. 对端不支持 Range → 自动回落单流，仍然下得对 ─────────────────────────
  await withTmp(async (partial) => {
    const srv = await startServer('norange');
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.ranged, false, '应回落单流');
    assert.equal(await fileSha256(partial), SHA);
    await srv.close();
    console.log('  ✓ 不支持 Range 时回落单流');
  });

  // ── 7. 单流失败：不留垃圾（没得续，留着只会挡下一次）────────────────────────
  await withTmp(async (partial) => {
    const srv = await startServer('norange');
    const boom = new Error('模拟断网');
    let calls = 0;
    await assert.rejects(downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4, onProgress: () => {},
      fetchImpl: async (u, init) => {
        calls += 1;
        if (calls === 1) return fetch(u, init);        // 探针照常
        throw boom;
      },
    }), /模拟断网/);
    assert.equal(fs.existsSync(partial), false, '单流失败要清干净 .partial');
    assert.equal(fs.existsSync(`${partial}.json`), false, '计划文件也要清掉');
    await srv.close();
    console.log('  ✓ 单流失败不留残留文件');
  });

  // ── 8. 多源：镜像可用时优先走镜像，中继一个字节都不用发 ──────────────────────
  await withTmp(async (partial) => {
    const mirror = await startServer('ok');
    const relay = await startServer('ok');
    const out = await downloadInstaller({
      urls: [mirror.url, relay.url], partial, total: SIZE, latest: LATEST,
      chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.source, mirror.url, '应走镜像');
    assert.equal(out.digest, SHA);
    assert.equal(relay.counts.range + relay.counts.plain, 0, '镜像成功时不该碰中继');
    await mirror.close(); await relay.close();
    console.log('  ✓ 多源：镜像优先，中继零请求');
  });

  // ── 9. 镜像内容是坏的（长度对、sha 不对）→ 整份作废，换中继重下 ───────────────
  await withTmp(async (partial) => {
    const mirror = await startServer('rotten');
    const relay = await startServer('ok');
    const out = await downloadInstaller({
      urls: [mirror.url, relay.url], partial, total: SIZE, latest: LATEST,
      chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.source, relay.url, '坏镜像必须被换掉');
    assert.equal(out.resumedBytes, 0, '坏内容不许被当成续传接着用');
    assert.equal(await fileSha256(partial), SHA, '最终文件必须是对的');
    await mirror.close(); await relay.close();
    console.log('  ✓ 镜像内容错 → sha 拦下并换源重下');
  });

  // ── 10. 镜像是上一版（长度就不对）→ 下载前挡掉，不浪费一整包流量 ──────────────
  await withTmp(async (partial) => {
    const mirror = await startServer('stale');
    const relay = await startServer('ok');
    const out = await downloadInstaller({
      urls: [mirror.url, relay.url], partial, total: SIZE, latest: LATEST,
      chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.source, relay.url);
    assert.equal(mirror.counts.range, 1, '只该发出探针那一个请求就放弃');
    assert.equal(await fileSha256(partial), SHA);
    await mirror.close(); await relay.close();
    console.log('  ✓ 镜像长度不符 → 探针阶段就换源');
  });

  // ── 11. 所有源都挂 → 报最后一个错，且分块进度留着下次续 ────────────────────────
  await withTmp(async (partial) => {
    const a = await startServer('dead');
    const b = await startServer('dead');
    await assert.rejects(downloadInstaller({
      urls: [a.url, b.url], partial, total: SIZE, latest: LATEST,
      chunkBytes: CHUNK, workers: 2, tries: 1, retryDelayMs: 1, onProgress: () => {},
    }), /分块响应 429/);
    assert.equal(fs.existsSync(partial), true, '网络类失败要保留 .partial');
    await a.close(); await b.close();
    console.log('  ✓ 全部源失败：报错且保留续传进度');
  });

  // ── 12. 下载地址 302 到签名地址（GitHub Release）→ 每块跟随跳转，照样分块并发 ───
  await withTmp(async (partial) => {
    const srv = await startServer('redirect', 20);
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4, onProgress: () => {},
    });
    assert.equal(out.ranged, true, '跳转之后仍应走分块');
    assert.equal(out.digest, SHA);
    assert.equal(srv.counts.plain, 0, '不该退成单流');
    assert.ok(srv.counts.redirects > Math.ceil(SIZE / CHUNK), '每一块都该从原地址重新跳（签名地址会过期）');
    await srv.close();
    console.log('  ✓ 302 跳转：分块逐块跟随，内容正确');
  });

  // ── 13. 跳转太多（超过分块上限）→ 不判失败，回落单流 ──────────────────────────
  await withTmp(async (partial) => {
    const srv = await startServer('longredirect');
    const out = await downloadInstaller({
      url: srv.url, partial, total: SIZE, latest: LATEST, chunkBytes: CHUNK, workers: 4,
      retryDelayMs: 1, onProgress: () => {},
    });
    assert.equal(out.ranged, false, '应回落单流');
    assert.equal(out.digest, SHA);
    await srv.close();
    console.log('  ✓ 跳转超限 → 回落单流下完');
  });

  // ── 14. 日志里不许出现设备令牌 ─────────────────────────────────────────────
  {
    const masked = maskUrl('https://relay.example.com/d/AbCdEf0123456789xyzTOKEN/client/download?x=1');
    assert.ok(!masked.includes('AbCdEf0123456789xyzTOKEN'), '令牌必须被抹掉：' + masked);
    assert.equal(masked, 'https://relay.example.com/d/…/client/download');
    console.log('  ✓ 日志 URL 抹掉设备令牌');
  }

  console.log('\nupdate-download: 全部通过');
}

run().catch((e) => { console.error(e); process.exit(1); });

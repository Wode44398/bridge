// 「下载到本地」的校验型取件（lib/downloadFile.js）：长度对不上就按 Range 续取，续不上就报错。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWholeFile, downloadPath } from './downloadFile.js';

const BYTES = Uint8Array.from({ length: 10 }, (_, i) => i);

function bodyOf(part) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(part);
      controller.close();
    },
  });
}

function res(status, headers, part) {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), body: bodyOf(part) };
}

test('整份取回：长度与声明一致就算成功', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(init?.headers?.Range || '');
    return res(200, { 'content-length': '10' }, BYTES);
  };
  const { blob, size } = await fetchWholeFile({ url: '/api/file', fetchImpl });
  assert.equal(size, 10);
  assert.equal(blob.size, 10);
  assert.deepEqual(calls, ['']);
});

test('中途断掉：按已收字节续取，最后长度凑齐', async () => {
  const ranges = [];
  const seen = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    ranges.push(init?.headers?.Range || '');
    n++;
    // 第一次：声明 10 字节，只发 4 字节就收尾（截断）
    if (n === 1) return res(200, { 'content-length': '10' }, BYTES.subarray(0, 4));
    // 第二次：Range 从 4 接着取
    return res(206, { 'content-range': 'bytes 4-9/10', 'content-length': '6' }, BYTES.subarray(4));
  };
  const { size } = await fetchWholeFile({ url: '/api/file', fetchImpl, onProgress: (s) => seen.push(s) });
  assert.equal(size, 10);
  assert.deepEqual(ranges, ['', 'bytes=4-']);
  assert.equal(seen.at(-1), 10);
});

test('服务端忽略 Range：整份重收也能成功', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n++;
    if (n === 1) return res(200, { 'content-length': '10' }, BYTES.subarray(0, 3));
    return res(200, { 'content-length': '10' }, BYTES);
  };
  const { size } = await fetchWholeFile({ url: '/api/file', fetchImpl });
  assert.equal(size, 10);
});

test('续取不齐：重试用尽后抛错，带上已收 / 应有字节数', async () => {
  const fetchImpl = async (url, init) => {
    const m = /^bytes=(\d+)-$/.exec(String(init?.headers?.Range || ''));
    const from = m ? Number(m[1]) : 0;
    return res(from ? 206 : 200,
      from ? { 'content-range': `bytes ${from}-9/10` } : { 'content-length': '10' },
      BYTES.subarray(from, from + 2));
  };
  await assert.rejects(fetchWholeFile({ url: '/api/file', fetchImpl, maxAttempts: 2 }), (e) => {
    assert.equal(e.received, 4);
    assert.equal(e.total, 10);
    return /incomplete/.test(e.message);
  });
});

test('超过上限：抛 too-large，交回浏览器原生下载', async () => {
  const fetchImpl = async () => res(200, { 'content-length': '999' }, BYTES);
  await assert.rejects(fetchWholeFile({ url: '/api/file', fetchImpl, maxBytes: 100 }), (e) => e.code === 'too-large');
});

test('HTTP 错误：不重试也不留字节', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n++;
    return { status: 404, ok: false, headers: new Headers(), body: null };
  };
  await assert.rejects(fetchWholeFile({ url: '/api/file', fetchImpl, maxAttempts: 2 }), /HTTP 404/);
  assert.equal(n, 2);
});

function head(status, headers) {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers), body: null };
}

test('无长度声明且探测不到：抛 unknown-length，退回浏览器原生下载', async () => {
  const fetchImpl = async (url, init) => {
    if (init?.method === 'HEAD') return head(200, {});            // HEAD 也没给长度
    return res(200, {}, BYTES.subarray(0, 4));                    // 分块发送：没有 Content-Length
  };
  await assert.rejects(fetchWholeFile({ url: '/api/file', fetchImpl }), (e) => e.code === 'unknown-length');
});

test('无长度声明但探测到总长：仍按总长校验，截断后按 Range 续取', async () => {
  const ranges = [];
  let gets = 0;
  const fetchImpl = async (url, init) => {
    if (init?.method === 'HEAD') return head(200, { 'content-length': '10' });
    ranges.push(init?.headers?.Range || '');
    gets++;
    if (gets === 1) return res(200, {}, BYTES.subarray(0, 4));    // 主请求分块，只发了 4 字节
    return res(206, { 'content-range': 'bytes 4-9/10' }, BYTES.subarray(4));
  };
  const { size } = await fetchWholeFile({ url: '/api/file', fetchImpl });
  assert.equal(size, 10);
  assert.deepEqual(ranges, ['', 'bytes=4-']);
});

test('只读路径不调用 fetchWholeFile：走浏览器直链', () => {
  // 分享页 / 访客：只读时交回浏览器原生下载，不把字节攒进内存（panelOps.download 按此分发）
  assert.equal(downloadPath({ readonly: true }), 'native');
  assert.equal(downloadPath({ readonly: false }), 'tracked');
  // 桌面壳 / 手机原生下载器各自的既有分支不变
  assert.equal(downloadPath({ desktopNative: true, readonly: true }), 'save-as');
  assert.equal(downloadPath({ nativeDownload: true, readonly: true }), 'app');
});

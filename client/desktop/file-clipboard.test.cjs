'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFileClipboard, decodeReadResult, samePathSet } = require('./file-clipboard.cjs');

const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');

test('decodeReadResult maps Explorer drop effects to cut/copy', () => {
  assert.deepEqual(decodeReadResult(b64({ paths: ['C:\\a.txt'], effect: 5 })), { paths: ['C:\\a.txt'], cut: false });
  assert.deepEqual(decodeReadResult(b64({ paths: ['C:\\中文 名.md'], effect: 2 })), { paths: ['C:\\中文 名.md'], cut: true });
  // PowerShell 把单元素数组折叠成标量、空剪贴板给 null
  assert.deepEqual(decodeReadResult(b64({ paths: 'C:\\x', effect: 0 })), { paths: ['C:\\x'], cut: false });
  assert.deepEqual(decodeReadResult(b64({ paths: null, effect: 0 })), { paths: [], cut: false });
});

test('samePathSet ignores order, case and trailing separators', () => {
  assert.equal(samePathSet(['C:\\A\\b', 'C:\\c\\'], ['c:\\c', 'c:\\a\\B']), true);
  assert.equal(samePathSet(['C:\\a'], ['C:\\a', 'C:\\b']), false);
});

test('write passes paths via stdin and read reports whether the clipboard is still ours', async () => {
  let clip = { paths: [], effect: 0 };
  const run = async (script, stdin) => {
    if (script.includes('SetFileDropList')) {
      const data = JSON.parse(Buffer.from(stdin, 'base64').toString('utf8'));
      clip = { paths: data.paths, effect: data.cut ? 2 : 5 };
      return { ok: true, stdout: 'ok' };
    }
    return { ok: true, stdout: b64(clip) };
  };
  const cb = createFileClipboard({ run, platform: 'win32' });
  assert.deepEqual(await cb.write(['C:\\a', 'C:\\a', 'C:\\b'], { cut: true }), { ok: true, count: 2, cut: true });
  assert.deepEqual(await cb.read(), { paths: ['C:\\a', 'C:\\b'], cut: true, ours: true });
  clip = { paths: ['D:\\other.txt'], effect: 5 };   // 用户随后在资源管理器里复制了别的
  assert.deepEqual(await cb.read(), { paths: ['D:\\other.txt'], cut: false, ours: false });
});

test('bursts of writes collapse to the latest one', async () => {
  const written = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const run = async (script, stdin) => {
    written.push(JSON.parse(Buffer.from(stdin, 'base64').toString('utf8')).paths[0]);
    if (written.length === 1) await gate;
    return { ok: true, stdout: 'ok' };
  };
  const cb = createFileClipboard({ run, platform: 'win32' });
  const p1 = cb.write(['C:\\1']);
  const p2 = cb.write(['C:\\2']);
  const p3 = cb.write(['C:\\3']);
  release();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, true);
  assert.equal(r2.superseded, true);
  assert.equal(r3.ok, true);
  assert.deepEqual(written, ['C:\\1', 'C:\\3']);
  assert.deepEqual(cb.lastWritten, { paths: ['C:\\3'], cut: false });
});

test('failed writes surface the PowerShell error', async () => {
  const cb = createFileClipboard({ run: async () => ({ ok: false, error: 'OpenClipboard failed' }), platform: 'win32' });
  await assert.rejects(cb.write(['C:\\x']), /OpenClipboard failed/);
});

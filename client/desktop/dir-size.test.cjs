'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDirSizer } = require('./dir-size.cjs');

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dirsize-'));
  const w = (rel, bytes) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(bytes)); };
  w('a/one.bin', 100);
  w('a/deep/two.bin', 250);
  w('a/deep/deeper/three.bin', 50);
  w('b/four.bin', 7);
  fs.mkdirSync(path.join(root, 'empty'));
  return root;
}

// 跑完一个作业，收集每个 key 的最终结果。
function run(sizer, client, targets) {
  return new Promise((resolve) => {
    const out = {};
    let left = targets.length;
    const { results } = sizer.start(client, targets, (evt) => {
      if (!evt.done) return;
      out[evt.key] = evt;
      if (--left === 0) resolve(out);
    });
    for (const [k, v] of Object.entries(results)) { out[k] = { ...v, cached: true }; left--; }
    if (left === 0) resolve(out);
  });
}

test('sums nested files, empty folders are zero', async () => {
  const root = tree();
  const sizer = createDirSizer();
  const r = await run(sizer, 'c', [
    { key: 'a', abs: path.join(root, 'a') },
    { key: 'b', abs: path.join(root, 'b') },
    { key: 'empty', abs: path.join(root, 'empty') },
  ]);
  assert.equal(r.a.size, 400); assert.equal(r.a.files, 3); assert.equal(r.a.partial, false);
  assert.equal(r.b.size, 7);
  assert.equal(r.empty.size, 0); assert.equal(r.empty.files, 0);
});

test('completed subtrees are cached and invalidate clears ancestors and descendants', async () => {
  const root = tree();
  const sizer = createDirSizer();
  await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }]);
  // 子目录已随父目录算过 → 直接命中缓存
  const sub = await run(sizer, 'c', [{ key: 'deep', abs: path.join(root, 'a', 'deep') }]);
  assert.equal(sub.deep.cached, true);
  assert.equal(sub.deep.size, 300);

  fs.writeFileSync(path.join(root, 'a', 'deep', 'deeper', 'new.bin'), Buffer.alloc(1000));
  sizer.invalidate(path.join(root, 'a', 'deep', 'deeper', 'new.bin'));
  const again = await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }, { key: 'deep', abs: path.join(root, 'a', 'deep') }]);
  assert.equal(again.a.cached, undefined);
  assert.equal(again.a.size, 1400);
  assert.equal(again.deep.size, 1300);

  // 目录被改名后同名新目录出现：后代缓存不能沿用
  await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }]);
  fs.renameSync(path.join(root, 'a', 'deep'), path.join(root, 'a', 'moved'));
  fs.mkdirSync(path.join(root, 'a', 'deep'));
  sizer.invalidate(path.join(root, 'a', 'deep'));
  const renamed = await run(sizer, 'c', [{ key: 'deep', abs: path.join(root, 'a', 'deep') }]);
  assert.equal(renamed.deep.size, 0);
});

test('shallow invalidate keeps untouched subtrees cached', async () => {
  const root = tree();
  const sizer = createDirSizer();
  await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }]);
  fs.writeFileSync(path.join(root, 'a', 'dropped.bin'), Buffer.alloc(5));
  sizer.invalidate(path.join(root, 'a'), { deep: false });
  const r = await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }, { key: 'deep', abs: path.join(root, 'a', 'deep') }]);
  assert.equal(r.deep.cached, true);
  assert.equal(r.a.size, 405);
});

test('invalidateMany: one pass drops each path, its ancestors and (deep) descendants; siblings stay cached', async () => {
  const root = tree();
  const sizer = createDirSizer();
  await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }, { key: 'b', abs: path.join(root, 'b') }]);
  const cachedBefore = sizer.cacheSize;
  // a/deep 深作废（连 a/deep/deeper 一起）、b 浅作废；root 作为两者的祖先也该掉
  sizer.invalidateMany([path.join(root, 'a', 'deep'), path.join(root, 'b')], { deep: true });
  assert.ok(sizer.cacheSize < cachedBefore);
  const r = await run(sizer, 'c', [
    { key: 'deeper', abs: path.join(root, 'a', 'deep', 'deeper') },
    { key: 'b', abs: path.join(root, 'b') },
  ]);
  assert.equal(r.deeper.cached, undefined);
  assert.equal(r.b.cached, undefined);
  assert.equal(r.deeper.size, 50);
  // 空列表 / 空值无害
  sizer.invalidateMany([]); sizer.invalidateMany([null, '']);
});

test('directory junctions are not followed', { skip: process.platform !== 'win32' }, async () => {
  const root = tree();
  fs.symlinkSync(path.join(root, 'a'), path.join(root, 'b', 'link-to-a'), 'junction');
  const sizer = createDirSizer();
  const r = await run(sizer, 'c', [{ key: 'b', abs: path.join(root, 'b') }]);
  assert.equal(r.b.size, 7);
  assert.equal(r.b.files, 1);
});

test('maxEntries stops early and marks partial without caching', async () => {
  const root = tree();
  const sizer = createDirSizer({ maxEntries: 2, statBatch: 1 });
  const r = await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }]);
  assert.equal(r.a.partial, true);
  const again = await run(sizer, 'c', [{ key: 'a', abs: path.join(root, 'a') }]);
  assert.equal(again.a.cached, undefined);
});

test('a new request from the same client cancels the previous job', async () => {
  const root = tree();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowFs = {
    readdir: async (...args) => { await gate; return fs.promises.readdir(...args); },
    lstat: (...args) => fs.promises.lstat(...args),
  };
  const sizer = createDirSizer({ fs: slowFs });
  const firstEvents = [];
  sizer.start('c', [{ key: 'a', abs: path.join(root, 'a') }], (e) => firstEvents.push(e));
  const second = new Promise((resolve) => sizer.start('c', [{ key: 'b', abs: path.join(root, 'b') }], (e) => { if (e.done) resolve(e); }));
  release();
  const done = await second;
  assert.equal(done.size, 7);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(firstEvents.filter((e) => e.done), []);
  assert.equal(sizer.activeJobs, 0);
});

test('TTL expires cached entries', async () => {
  const root = tree();
  let t = 0;
  const sizer = createDirSizer({ now: () => t, ttlMs: 1000 });
  await run(sizer, 'c', [{ key: 'b', abs: path.join(root, 'b') }]);
  t = 500;
  assert.equal((await run(sizer, 'c', [{ key: 'b', abs: path.join(root, 'b') }])).b.cached, true);
  t = 2000;
  assert.equal((await run(sizer, 'c', [{ key: 'b', abs: path.join(root, 'b') }])).b.cached, undefined);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const caps = require('./server-caps.cjs');

// 假服务端：path → { status, body }；body 为对象时按 JSON 回，字符串原样回；值为 Error 时模拟网络错误
function fakeFetch(routes) {
  const seen = [];
  const fn = async (url) => {
    const p = new URL(url).pathname;
    seen.push(p);
    const r = routes[p];
    if (r instanceof Error) throw r;
    const status = r ? r.status : 404;
    const body = r ? r.body : 'not found';
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
    };
  };
  fn.seen = seen;
  return fn;
}

test('有 /api/app/caps：按它说的，没列出的键当没有', async () => {
  const f = fakeFetch({ '/api/app/caps': { status: 200, body: { app: 'bridge', distro: 'muse', v: 1, caps: { wco: true, quick: false } } } });
  const r = await caps.probe('https://m.example.com/', f);
  assert.equal(r.source, 'caps');
  assert.equal(r.distro, 'muse');
  assert.equal(r.caps.wco, true);
  assert.equal(r.caps.quick, false);
  assert.equal(r.caps.devices, false);
  assert.deepEqual(f.seen, ['/api/app/caps'], '问到了就不再问 hello');
});

test('没有 caps 但有 hello：caps 之前的 bridge，全开', async () => {
  const f = fakeFetch({ '/api/app/hello': { status: 200, body: { v: 2, id: 'srv_0123456789abcdef0123' } } });
  const r = await caps.probe('https://old.example.com', f);
  assert.equal(r.source, 'legacy');
  assert.deepEqual({ ...r.caps }, { ...caps.FULL });
});

test('两个都没有（Muse 现行版）：纯网页', async () => {
  const r = await caps.probe('https://muse.example.com', fakeFetch({}));
  assert.equal(r.source, 'none');
  assert.deepEqual({ ...r.caps }, { ...caps.WEB_ONLY });
});

test('回的不是 JSON / 不是 bridge 的 JSON：不当成声明，接着看 hello', async () => {
  const html = { status: 200, body: '<!doctype html>' };
  assert.equal((await caps.probe('https://x.example.com', fakeFetch({ '/api/app/caps': html, '/api/app/hello': html }))).source, 'none');
  const other = { status: 200, body: { app: 'something-else', caps: { wco: true } } };
  assert.equal((await caps.probe('https://x.example.com', fakeFetch({ '/api/app/caps': other }))).source, 'none');
});

test('网络错误 / 5xx / 别的 4xx：说不准，回 null', async () => {
  assert.equal(await caps.probe('https://x.example.com', fakeFetch({ '/api/app/caps': new Error('ECONNRESET') })), null);
  assert.equal(await caps.probe('https://x.example.com', fakeFetch({ '/api/app/caps': { status: 502, body: 'bad gateway' } })), null);
  assert.equal(await caps.probe('https://x.example.com', fakeFetch({ '/api/app/caps': { status: 403, body: 'denied' } })), null);
  // caps 404 之后 hello 出网络错误：同样说不准，别把一台 bridge 误判成纯网页
  assert.equal(await caps.probe('https://x.example.com', fakeFetch({ '/api/app/hello': new Error('timeout') })), null);
  assert.equal(await caps.probe('', fakeFetch({})), null);
});

test('记忆：按 origin 存取（大小写 / 路径 / 末尾斜杠不算差别），最多留 8 个最近的', () => {
  let cfg = { other: 1 };
  cfg = caps.remember(cfg, 'https://Muse.Example.com/app/', { caps: caps.WEB_ONLY, distro: '', source: 'none' }, new Date('2026-10-27T00:00:00Z'));
  assert.equal(cfg.other, 1, '别的配置原样保留');
  assert.deepEqual({ ...caps.cached(cfg, 'https://muse.example.com') }, { ...caps.WEB_ONLY });
  assert.equal(caps.cached(cfg, 'https://other.example.com'), null);
  for (let i = 0; i < 10; i++) {
    cfg = caps.remember(cfg, `https://s${i}.example.com`, { caps: caps.FULL }, new Date(Date.UTC(2026, 9, 28, i)));
  }
  assert.equal(Object.keys(cfg.serverCaps).length, 8);
  assert.equal(caps.cached(cfg, 'https://muse.example.com'), null, '最早的被挤掉');
  assert.ok(caps.cached(cfg, 'https://s9.example.com'));
  // 坏数据不炸
  assert.equal(caps.cached({ serverCaps: 'x' }, 'https://a.example.com'), null);
  assert.equal(caps.cached(null, 'https://a.example.com'), null);
});

test('effective / has / same', () => {
  assert.equal(caps.effective('managed', caps.WEB_ONLY), caps.FULL, '本机服务端恒全有');
  assert.equal(caps.effective('attach', null), caps.FULL);
  assert.equal(caps.effective('remote', null), null);
  assert.equal(caps.has(null, 'wco'), true, '没问过 = 按全有（旧行为），问到了再说');
  assert.equal(caps.has(caps.WEB_ONLY, 'wco'), false);
  assert.equal(caps.same(caps.FULL, caps.normalize({ ...caps.FULL })), true);
  assert.equal(caps.same(caps.FULL, caps.WEB_ONLY), false);
  assert.equal(caps.same(null, caps.FULL), false);
  assert.equal(caps.same(null, null), true);
});

// 换号会丢掉整段提示缓存：瞬时限流、模型过载、短暂停顿都留在原号，只有额度用完或长时间恢复不了才换。
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'bridge-agy-keep-'));
Object.assign(process.env, { BRIDGE_DATA_ROOT: tmp, AGY_OAUTH_CLIENT_ID: 'test.apps.googleusercontent.com', AGY_OAUTH_CLIENT_SECRET: 'test-secret' });
const accounts = await import('./accounts.mjs');
const oauth = await import('./oauth.mjs');
const quota = await import('./quota.mjs');
const router = await import('./router.mjs');
const upstream = await import('./upstream.mjs');

function resetAll() {
  upstream._resetUpstreamForTest();
  oauth._resetOAuthForTest();
  quota._resetQuotaCacheForTest();
  router._resetRouterForTest();
  const u = Math.random().toString(16).slice(2);
  accounts._setAccountsFileForTest(path.join(tmp, `a-${u}.json`));
  quota._setQuotaCacheFileForTest(path.join(tmp, `q-${u}.json`));
  router._setDispatchFileForTest(path.join(tmp, `d-${u}.json`));
}
after(() => { resetAll(); rmSync(tmp, { recursive: true, force: true }); });

const MODEL = 'gemini-4-neon-high';
const SID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const err = (status, reason, extra = {}) => [status, { error: { code: status, message: 'x', details: [{ reason, metadata: extra }] } }];
const THROTTLE = err(429, 'RATE_LIMIT_EXCEEDED');
const OVERLOAD = err(503, 'MODEL_CAPACITY_EXHAUSTED');
const EMPTY = err(429, 'QUOTA_EXHAUSTED', { quotaResetDelay: '2h' });
const buckets = (used) => ['5h', 'weekly'].map((window) => ({ id: 'gemini-' + window, group: 'Gemini', window, usedPct: used, resetAt: Date.now() + 100 * 3600_000 }));

/** answer(第几次, 'a'|'b') → [状态, 正文] | null（成功）。seen 是每次请求落在哪个号上 */
async function setup(strategy, answer, names = ['a', 'b']) {
  resetAll();
  const [a, b, c] = names.map((k) => accounts.addAccount({ label: k, refreshToken: '1//rt-' + k, email: k + '@example.com', project: 'p-' + k, tierId: 'g1-pro-tier', tierName: 'Google AI Pro' }).id);
  accounts.deleteAccount(accounts.localAccountId());
  accounts.setActive(a);
  accounts.setRouterSettings({ enabled: true, strategy, seamless: true });
  quota._setQuotaFetchForTest(async () => new Response('{}', { status: 500 }));
  quota.noteQuotaBuckets(a, buckets(10));
  quota.noteQuotaBuckets(b, buckets(10));
  if (c) quota.noteQuotaBuckets(c, buckets(40));
  oauth._setOAuthFetchForTest(async (_u, init) => new Response(JSON.stringify({ access_token: 'tok-' + /rt-(\w)/.exec(decodeURIComponent(String(init.body)))[1], expires_in: 3600 }), { status: 200 }));
  upstream._setBusyWaitsForTest([5, 5, 5]);
  const seen = [];
  upstream._setUpstreamFetchForTest(async (_u, init) => {
    const k = /tok-(\w)/.exec(init.headers.authorization)[1];
    seen.push(k);
    const bad = answer(seen.length, k);
    if (bad) return new Response(JSON.stringify(bad[1]), { status: bad[0], headers: { 'content-type': 'application/json' } });
    return new Response('data: {"response":{"usageMetadata":{"totalTokenCount":1}}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
  const base = await upstream.ensureAgyUpstream();
  const send = async (over = {}, signal) => {
    const r = await fetch(`${base}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: 'Bearer host' },
      body: JSON.stringify({ project: 'h', model: MODEL, requestType: 'agent', requestId: `agent/${SID}/1/r`, request: { sessionId: 'in' }, ...over }),
    });
    return { status: r.status, text: await r.text() };
  };
  return { a, b, c, seen, send };
}

/** 把钟拨快 ms 再跑 fn */
async function later(ms, fn) {
  const real = Date.now;
  Date.now = () => real() + ms;
  try { return await fn(); } finally { Date.now = real; }
}

test('错误分类：并发限流、过载、额度用完是三回事', () => {
  const kind = ([status, body]) => upstream.classifyUpstreamError(status, JSON.stringify(body));
  assert.equal(kind(THROTTLE), 'throttle');
  assert.equal(kind(OVERLOAD), 'capacity');
  assert.equal(kind(EMPTY), 'rate_limit');
  assert.equal(upstream.classifyUpstreamError(429, 'RATE_LIMIT_EXCEEDED QUOTA_EXHAUSTED'), 'rate_limit');
  assert.equal(upstream.classifyUpstreamError(429, 'RESOURCE_EXHAUSTED'), 'rate_limit');
});

for (const strategy of ['smart', 'fill', 'primary']) {
  test(`${strategy}：瞬时限流与过载在原号上重发，不换号、不把额度标成用完`, async () => {
    for (const bad of [THROTTLE, OVERLOAD]) {
      const { a, seen, send } = await setup(strategy, (n) => (n === 2 || n === 3 ? bad : null));
      assert.equal((await send()).status, 200);
      assert.equal((await send()).status, 200);
      assert.equal((await send()).status, 200);
      assert.equal(new Set(seen).size, 1, seen.join());
      assert.equal(seen.length, 5);
      assert.equal(router.accountBlock(a, MODEL), null);
      assert.equal(quota.accountQuotaSnapshot(a).gemini_5h.usedPct, 10);
    }
  });

  test(`${strategy}：额度用完照旧当场换号`, async () => {
    const first = {};
    const { seen, send } = await setup(strategy, (n, k) => { first.k ||= k; return n >= 2 && k === first.k ? EMPTY : null; });
    await send();
    assert.equal((await send()).status, 200);
    assert.notEqual(seen.at(-1), seen[0]);
    assert.equal(seen.length, 3);
  });
}

test('一直过载：先把错误交回 agy；满一分钟还不行才换号；中间成功过就重新计时', async () => {
  let bad = true;
  const first = {};
  const { seen, send } = await setup('smart', (_n, k) => { first.k ||= k; return bad && k === first.k ? OVERLOAD : null; });
  assert.equal((await send()).status, 503);
  assert.equal(seen.length, 4);
  bad = false;
  await later(30_000, send);
  bad = true;
  assert.equal((await later(70_000, send)).status, 503, '成功过一次，重新计时');
  assert.equal(new Set(seen).size, 1);
  assert.equal((await later(140_000, send)).status, 200);
  assert.notEqual(seen.at(-1), first.k);
});

test('后台小请求一直过载，不把主对话挪走', async () => {
  let sideBad = false;
  const { seen, send } = await setup('smart', () => (sideBad ? OVERLOAD : null));
  await send();
  sideBad = true;
  const side = { model: 'gemini-3.5-flash-lite', requestType: 'agent_monitoring' };
  assert.equal((await send(side)).status, 503);
  assert.equal((await later(90_000, () => send(side))).status, 503);
  sideBad = false;
  await later(91_000, send);
  assert.equal(new Set(seen).size, 1, seen.join());
});

test('恢复时间写成毫秒：按毫秒等，不当成分钟', async () => {
  const reset = upstream.parseGoogleResetMs('{"quotaResetDelay":"538.066ms"}') - Date.now();
  assert.ok(reset > 400 && reset < 600, String(reset));
  assert.ok(Math.abs(upstream.parseGoogleResetMs('{"quotaResetDelay":"1h2m3s"}') - Date.now() - 3_723_000) < 100);
  const { seen, send } = await setup('smart', (n) => (n === 1 ? err(429, 'RATE_LIMIT_EXCEEDED', { quotaResetDelay: '38.5ms' }) : null));
  assert.equal((await send()).status, 200);
  assert.equal(new Set(seen).size, 1);
  assert.equal(seen.length, 2);
});

test('满一分钟换走之后重新计时；隔很久的两次失败不连着算', async () => {
  const { seen, send } = await setup('primary', (_n, k) => (k === 'a' ? OVERLOAD : null));
  await send();
  await later(40_000, send);
  assert.equal((await later(65_000, send)).status, 200);
  assert.equal(seen.at(-1), 'b');
  const far = await setup('smart', () => THROTTLE);
  await far.send();
  assert.equal((await later(150_000, far.send)).status, 429);
  assert.equal(new Set(far.seen).size, 1);
  assert.equal(router.shouldLeaveBusy('s', 'x', MODEL, 1_000), false);
  assert.equal(router.shouldLeaveBusy('s', 'x', MODEL, 61_000), true);
  assert.equal(router.shouldLeaveBusy('s', 'x', MODEL, 62_000), false, '换走后重新计时');
});

test('primary：过载换走后，用别的型号的新会话不把共用的号拉回去；冷却过了回首选号，碰到一次抖动仍在原号重发', async () => {
  let bad = () => true;
  const { seen, send } = await setup('primary', (_n, k) => (k === 'a' && bad() ? OVERLOAD : null));
  for (const at of [0, 40_000, 65_000]) await later(at, send);
  assert.equal(seen.at(-1), 'b');
  seen.length = 0;
  const fresh = (i, model) => ({ model, requestId: `agent/${String(i).repeat(8)}-0000-0000-0000-000000000000/1/r`, request: { sessionId: 'n' + i } });
  for (const i of [1, 2, 3]) {
    await later(66_000 + i * 1000, () => send(fresh(i, 'gemini-3.5-flash')));
    await later(66_500 + i * 1000, send);
  }
  assert.deepEqual(new Set(seen), new Set(['b']));
  seen.length = 0;
  let once = true;
  bad = () => once && !(once = false);
  await later(200_000, () => send(fresh(4, MODEL)));
  assert.deepEqual(seen, ['a', 'a']);
});

test('smart：给新会话挑号时避开对这个型号还在冷却的号', async () => {
  const { a, b, c, send, seen } = await setup('smart', () => null, ['a', 'b', 'c']);
  await router.noteLimitHit(a, { kind: 'capacity', model: MODEL });
  await router.noteLimitHit(b, { kind: 'capacity', model: MODEL });
  await send();
  assert.deepEqual(seen, ['c']);
  assert.equal(router.accountBlock(c, MODEL), null);
  await send({ model: 'gemini-3.5-flash', requestId: 'agent/99999999-0000-0000-0000-000000000000/1/r', request: { sessionId: 'z' } });
  assert.notEqual(seen[1], 'c');
});

test('同号别的会话一直成功，被限流的那条满一分钟照样换号', async () => {
  const other = '11111111-2222-3333-4444-555555555555';
  let mine = false;
  const { seen, send } = await setup('fill', (_n, k) => (mine && k === 'a' ? THROTTLE : null));
  const ok = { requestId: `agent/${other}/1/r`, request: { sessionId: 'other' } };
  for (const at of [0, 30_000]) {
    mine = true;
    assert.equal((await later(at, send)).status, 429);
    mine = false;
    assert.equal((await later(at + 5_000, () => send(ok))).status, 200);
  }
  mine = true;
  assert.equal((await later(62_000, send)).status, 200);
  assert.equal(seen.at(-1), 'b');
});

test('上游说要等两小时：当场换号，冷却到那时；同号别的型号不受影响', async () => {
  const first = {};
  const { a, b, seen, send } = await setup('smart', (_n, k) => { first.k ||= k; return k === first.k ? err(429, 'RATE_LIMIT_EXCEEDED', { quotaResetDelay: '2h' }) : null; });
  assert.equal((await send()).status, 200);
  assert.equal(seen.length, 2);
  const left = first.k === 'a' ? a : b;
  assert.ok(router.accountBlock(left, MODEL).until - Date.now() > 100 * 60_000);
  assert.equal(router.accountBlock(left, 'gemini-3.5-flash'), null);
});

test('上游要求等一阵、或没开自动路由：不在代理里等，原样交回', async () => {
  const { send, seen } = await setup('smart', () => err(429, 'RATE_LIMIT_EXCEEDED', { quotaResetDelay: '45s' }));
  assert.equal((await send()).status, 429);
  assert.equal(seen.length, 1);
  const off = await setup('smart', () => THROTTLE);
  accounts.setRouterSettings({ enabled: false });
  assert.equal((await off.send()).status, 429);
  assert.equal(off.seen.length, 1);
});

test('等待重发时 agy 断开：不再往上游发', async () => {
  const { send, seen } = await setup('smart', () => THROTTLE);
  upstream._setBusyWaitsForTest([200]);
  const ctl = new AbortController();
  const p = send({}, ctl.signal).catch(() => {});
  while (!seen.length) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 30));
  ctl.abort();
  await p;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(seen.length, 1);
  assert.deepEqual(router.routerStatus().dispatch.running, []);
});

test('智能分派：停一阵再发，别的号更宽裕也留在原号；停很久、或原号快用满才换', async () => {
  const cases = [[14 * 60_000, 60, true], [55 * 60_000, 60, true], [65 * 60_000, 60, false], [14 * 60_000, 99, false]];
  for (const [gap, used, stays] of cases) {
    const { a, b, send, seen } = await setup('smart', () => null);
    await send();
    const [mine, other] = seen[0] === 'a' ? [a, b] : [b, a];
    quota.noteQuotaBuckets(mine, buckets(used));
    quota.noteQuotaBuckets(other, buckets(0));
    await later(gap, send);
    assert.equal(seen[1] === seen[0], stays, `停 ${gap / 60_000} 分钟、用了 ${used}%`);
  }
});

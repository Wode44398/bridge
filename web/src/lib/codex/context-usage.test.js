import test from 'node:test';
import assert from 'node:assert/strict';
import { cacheStage, contextRows } from './context-usage.js';

const parts = { tools: 12001, skills: 3801, memory: 3400, instructions: 5099 };
const usage = { used: 123459, total: 200000, baseTokens: 32123, recallTokens: 1200, cachedInputTokens: 89000 };

test('老线程的工具清单保持冻结，仅从新版预览补上原生工具', () => {
  const ctx = { used: 30000, parts: { tools: 2000 } };
  const preview = { parts: { tools: 14000 }, dynamicToolTokens: 10000 };
  assert.equal(contextRows(ctx, preview).find(r => r.key === 'tools').tokens, 6000);
  assert.equal(contextRows(ctx).find(r => r.key === 'tools').tokens, 2000);
});

test('按首轮开销校准，缓存命中不重复计入，额外召回只归到记忆', () => {
  const preview = { parts, measured: true, used: 80808 };
  const rows = contextRows(usage, preview);
  assert.equal(rows.reduce((sum, row) => sum + row.tokens, 0), usage.used);
  assert.equal(rows.at(-1).tokens, usage.used - usage.baseTokens - usage.recallTokens);
  assert.deepEqual(rows, contextRows({ ...usage, cachedInputTokens: 0 }, preview));
  const mem = list => list.find(row => row.key === 'memory').tokens;
  assert.equal(mem(rows) - mem(contextRows({ ...usage, recallTokens: 0 }, preview)), 1200);
});

test('草稿没有对话内容，压缩、缺失预览与零用量不产生负数或重复占用', () => {
  const draft = { parts, used: 28000, draft: true };
  assert.equal(contextRows(draft).some(r => r.key === 'messages'), false);
  assert.equal(contextRows(draft).reduce((a, r) => a + r.tokens, 0), draft.used);
  for (const used of [1, 532, 1700, 34567, 45000, 150000]) {
    const rows = contextRows({ ...usage, used, parts });
    assert.equal(rows.reduce((a, r) => a + r.tokens, 0), used);
    assert.ok(rows.every(r => r.tokens > 0));
  }
  assert.deepEqual(contextRows({ ...usage, used: 0, parts }), []);
  assert.deepEqual(contextRows(usage), []);
});

test('仅空闲时提示，关闭、未知与本机模型不提示，手动时长覆盖自动估计', () => {
  const c = { ...usage, cacheTtlMin: 30, updatedAt: 20000 };
  const at = (min, prefs = {}, busy = false, ctx = c) => cacheStage(ctx, prefs, busy, c.updatedAt + min * 60_000);
  assert.equal(at(22), null);
  assert.deepEqual(at(24), { long: true, minutes: 6 });
  assert.deepEqual(at(30), { long: true, minutes: 0 });
  assert.equal(at(30, { cacheExpiry: 'off' }), null);
  assert.equal(at(30, {}, true), null);
  assert.equal(at(30, {}, false, { ...c, cacheTtlMin: null }), null);
  assert.equal(at(30, { cacheMinutes: '5' }, false, { ...c, cacheDisabled: true }), null);
  assert.deepEqual(at(4, { cacheMinutes: '5' }), { long: true, minutes: 1 });
});

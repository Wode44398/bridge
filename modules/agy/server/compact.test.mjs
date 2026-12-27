// 自动压缩线：目录里官方的线先记下，再按滑块的比例往前提；已挂着的会话下一轮重挂。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'agy-compact-'));
process.env.BRIDGE_DATA_ROOT = tmp;
const { applyCompactLimits, _setCompactFracForTest } = await import('./compact.mjs');
const { _resetAgyContextLimitsForTest, lookupModelContextLimit, officialLimits } = await import('./context-limits.mjs');
const { sanitizeAgySettings } = await import('./settings.mjs');
const { AcpClient } = await import('./acp/client.mjs');
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const cp = (o) => ({ stringValue: JSON.stringify({ enabled: true, token_threshold: '50000', ...o }) });
const catalog = () => JSON.stringify({ models: {
  'gemini-4-neon-high': { maxTokens: 1_048_576, modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: cp({ max_token_limit: '512000' }), other: { boolValue: true } } } },
  'claude-opus-5-5-high': { maxTokens: 1_000_000, modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: cp({ max_token_limit: '256000' }), 'CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k': cp({ max_token_limit: '840000' }) } } },
  small: { maxTokens: 131_072, modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: cp({ max_token_limit: '80000' }) } } },
  off: { maxTokens: 100_000, modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: cp({ max_token_limit: '90000', enabled: false }) } } },
} });
const line = (text, id, key = 'CASCADE_USE_EXPERIMENT_CHECKPOINTER') => JSON.parse(JSON.parse(text).models[id].modelExperiments.experiments[key].stringValue);

test('没拖过：目录一个字不改，官方的线记下来给界面当「共多少」', () => {
  _resetAgyContextLimitsForTest(); _setCompactFracForTest(null);
  assert.equal(applyCompactLimits(catalog()), catalog());
  assert.equal(lookupModelContextLimit('gemini-4-neon', { thoughtLevel: 'high', liveLimits: officialLimits() }), 512_000);
  assert.equal(lookupModelContextLimit('claude-opus-5-5', { thoughtLevel: 'high', liveLimits: officialLimits() }), 840_000);
});

test('拖到一半：每条线都按比例提前，界面上的「共多少」不跟着缩', () => {
  _setCompactFracForTest(0.5);
  const t = applyCompactLimits(catalog());
  assert.equal(line(t, 'gemini-4-neon-high').max_token_limit, '256000');
  assert.equal(line(t, 'gemini-4-neon-high').token_threshold, '50000');
  assert.equal(line(t, 'claude-opus-5-5-high', 'CASCADE_USE_EXPERIMENT_CHECKPOINTER/claude-1m_840k').max_token_limit, '420000');
  assert.equal(line(t, 'claude-opus-5-5-high').max_token_limit, '128000');
  assert.equal(line(t, 'claude-opus-5-5-high').token_threshold, '25600', '压缩后留的不能比线还大');
  // 比例全局一个：拖到底时小窗口型号不能跟着低到装不下系统提示词
  _setCompactFracForTest(0.12);
  const low = applyCompactLimits(catalog());
  assert.deepEqual([line(low, 'gemini-4-neon-high').max_token_limit, line(low, 'small').max_token_limit], ['100000', '48000']);
  assert.equal(line(t, 'off').max_token_limit, '90000');
  assert.equal(lookupModelContextLimit('gemini-4-neon-high', { liveLimits: officialLimits() }), 512_000);
});

test('成员那份目录不改；认不得的应答原样转发', () => {
  _setCompactFracForTest(0.5);
  assert.equal(applyCompactLimits(catalog(), 'member'), catalog());
  for (const s of ['oops', '{"error":1}', 'null']) assert.equal(applyCompactLimits(s), s);
});

test('设置：只收 0 到 1 之间的比例，别的当没拖过', () => {
  for (const [v, want] of [[0.4, 0.4], [1, null], [0, null], ['0.4', null], [undefined, null]]) assert.equal(sanitizeAgySettings({ compactFrac: v }).compactFrac, want);
});

test('压缩点改了：已挂着的下一轮先关掉重挂；后台任务在跑的先留着；备用会话不管', async () => {
  const c = new AcpClient({ command: 'x' });
  const closed = [];
  c.request = async (m, p) => { closed.push([m, p.sessionId]); return {}; };
  for (const id of ['a', 'b', 'spare']) c.mountedSessions.set(id, {});
  c.spareSessions.set ? c.spareSessions.set('spare', {}) : c.spareSessions.add('spare');
  c.bgHandlers = { hasAliveBackground: (id) => id === 'b' };
  c.noteCatalogChanged();
  assert.equal(c.premounted.has('spare'), false);
  await c._settlePremountUnlocked('a', {});
  await c._settlePremountUnlocked('b', {});
  assert.deepEqual(closed, [['session/close', 'a']]);
  assert.deepEqual([c.mountedSessions.has('a'), c.mountedSessions.has('b'), c.premounted.has('b')], [false, true, true]);
  c.bgHandlers = null;
  await c._settlePremountUnlocked('b', {});
  assert.equal(c.mountedSessions.has('b'), false);
});

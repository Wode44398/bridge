import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MISS_MAX, VISIBLE_GAP, dayOf, helloWantsCheck, nextPhase, shouldOffer, visibleWantsCheck } from './updatePromptCore.js';

test('重连：服务器版本和装着的不同、且没问过才检查', () => {
  assert.equal(helloWantsCheck('12.67', { mine: '12.62', checked: '12.66' }), true);
  assert.equal(helloWantsCheck('12.67', { mine: '12.62', checked: '12.67' }), false);
  assert.equal(helloWantsCheck('12.67', { mine: '12.67', checked: '' }), false);
  assert.equal(helloWantsCheck('', { mine: '12.62' }), false);   // 老服务端不带版本
});

test('切回前台：按间隔限频', () => {
  assert.equal(visibleWantsCheck(VISIBLE_GAP * 5, VISIBLE_GAP * 4 + 1), false);
  assert.equal(visibleWantsCheck(VISIBLE_GAP * 5, VISIBLE_GAP * 4), true);
  assert.equal(visibleWantsCheck(VISIBLE_GAP * 5, 0), true);
});

test('更新卡：只为更新的版本弹；选了稍后当天不再弹，次日恢复', () => {
  const now = new Date(2026, 11, 30, 23, 0).getTime(), v = { code: 1080 };
  assert.equal(shouldOffer(v, { mine: 1075, now }), true);
  assert.equal(shouldOffer(v, { mine: 1080, now }), false);
  assert.equal(shouldOffer({ ...v, available: false }, { mine: 1075, now }), false);
  assert.equal(shouldOffer({ code: 1081 }, { mine: 1075, later: dayOf(now), now }), false);
  assert.equal(shouldOffer(v, { mine: 1075, later: dayOf(now), now: now + 2 * 3600_000 }), true);
});

test('下载状态：头几次 none 不算失败；别的版本的包不算就绪', () => {
  let s = { phase: 'downloading', pct: 0, misses: 0 };
  for (let i = 1; i < MISS_MAX; i++) s = nextPhase(s, { state: 'none' }, 9);
  assert.equal(s.phase, 'downloading');
  assert.equal(nextPhase(s, { state: 'none' }, 9).phase, 'failed');
  s = nextPhase(s, { state: 'downloading', pct: 40, code: 9 }, 9);
  assert.deepEqual(s, { phase: 'downloading', pct: 0.4, misses: 0 });
  assert.equal(nextPhase(s, { state: 'ready', code: 8 }, 9).phase, 'downloading');
  assert.equal(nextPhase(s, { state: 'ready', code: 9 }, 9).phase, 'ready');
});

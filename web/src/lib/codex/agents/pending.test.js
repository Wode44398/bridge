import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from '../store/test-rig.mjs';

const { codex, current, threadOf, leadOf } = await load('codex/store/state.svelte.js');
const { watchBus } = await load('codex/store/run.svelte.js');
const { codexApi } = await load('codex/api.js');
const bus = await load('bus.js');
codexApi.active = async () => ({ runs: [] });
watchBus();

test('A 主轮结束后子卡到达，停留 B 时只有 A 标记待处理，重连恢复并在最后一张答完后清除', () => {
  const a = threadOf('A'), b = threadOf('B');
  codex.sessionId = 'B';
  codex.recoveries.A = { sessionId: 'A', turnId: 'T' };
  codex.unread.A = 'done';
  bus.emit({ type: 'question', sessionId: 'A', pending: true, kind: 'permission' });
  assert.equal(leadOf('A'), 'ask');
  assert.equal(leadOf('B'), '');
  assert.equal(current(), b);
  assert.equal(a.ask, null);
  assert.equal(b.ask, null);
  assert.equal(a.running, false);
  bus.emit({ type: 'hello', pending: [], runs: [] });
  assert.equal(leadOf('A'), 'unread');
  bus.emit({ type: 'hello', pending: ['A', 'unopened'], runs: [] });
  assert.equal(leadOf('A'), 'ask');
  assert.equal(leadOf('unopened'), 'ask');
  assert.equal(codex.threads.unopened, undefined);
  bus.emit({ type: 'question', sessionId: 'A', pending: true });
  assert.equal(leadOf('A'), 'ask');
  bus.emit({ type: 'question', sessionId: 'A', pending: false });
  assert.equal(leadOf('A'), 'unread');
  assert.equal(leadOf('unopened'), 'ask');
  assert.equal(current().ask, null);
});

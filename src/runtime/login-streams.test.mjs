import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerLoginStreams } from './login-streams.mjs';
import { ownerKey } from './principal.mjs';

test('撤销登录只断开对应订阅，停用账号断开其余订阅，不干扰已结束的响应', () => {
  const sessionEvents = new EventEmitter(), accountEvents = new EventEmitter();
  let watch;
  registerLoginStreams({ use(fn) { watch = fn; } }, {
    identify: req => req, sessionEvents, accountEvents, adminCredential: req => req.cred,
    sessionInfo: token => ({ sid: token }),
  });
  function open(id, pathname = '/api/stream') {
    const res = new EventEmitter();
    res.count = 0;
    res.destroy = () => { res.count++; res.emit('close'); };
    watch(id, res, { pathname });
    return res;
  }
  const first = { kind: 'user', user: 'one', sid: 'a' };
  const closed = Object.assign(new EventEmitter(), { destroyed: true, destroy: () => assert.fail('重复关闭') });
  watch(first, closed, { pathname: '/api/stream' });
  assert.equal(closed.listenerCount('close'), 0);
  const finished = open(first);
  finished.emit('finish');
  const bus = open(first), term = open(first, '/api/claude/term/stream');
  const ready = open(first);
  ready.headersSent = true;
  let last;
  ready.end = data => { last = data; ready.emit('finish'); };
  const browser = open({ ...first, sid: 'b' }, '/api/claude/browser/stream');
  const other = open({ ...first, user: 'two', sid: 'c' }, '/api/attach');
  const admin = open({ kind: 'admin', cred: { via: 'session', token: 'd' } });
  const ordinary = open(first, '/api/chat/prewarm');
  const paths = ['/api/chat', '/api/codex/attach', '/api/agy/attach', '/api/codex/subagents/stream'];
  const chats = paths.map(path => open(first, path));
  const otherDevice = paths.map(path => open({ ...first, sid: 'b' }, path));
  const adminChats = paths.map(path => open({ kind: 'admin', cred: { via: 'session', token: 'd' } }, path));
  sessionEvents.emit('ended', ['a', 'd']);
  assert.equal(last, 'data: {"type":"me.changed"}\n\n');
  assert.equal(ready.count, 0);
  const counts = () => [bus, term, browser, other, admin, finished, ordinary].map(res => res.count);
  assert.deepEqual(counts(), [1, 1, 0, 0, 1, 0, 0]);
  for (const r of [...chats, ...adminChats]) assert.equal(r.count, 1);
  for (const r of otherDevice) assert.equal(r.count, 0);
  accountEvents.emit('ended', { key: ownerKey('user', 'one') });
  assert.deepEqual(counts(), [1, 1, 1, 0, 1, 0, 0]);
  for (const r of [...chats, ...otherDevice]) assert.equal(r.count, 1);
});

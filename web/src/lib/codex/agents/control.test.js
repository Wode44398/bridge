import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindAgents, filterAgents } from './workflow.js';
import { agentFrame } from './view.js';
import { canResumeAgent, canStopAgent, resumePlan, stillCurrent } from './control.js';
import { childRequests, requestSource, visibleRequest } from './requests.js';

const live = { id: 'child', status: 'running', turnId: 'turn', canStop: true };

test('从工作记录直接打开第 65 项保留所属批次，排除重复事件、同级和上级', () => {
  const rows = Array.from({ length: 65 }, (_, i) => ({
    kind: 'agent', act: 'started', threads: ['id' + i], paths: ['/root/parent/task' + i],
  }));
  rows.splice(1, 0, rows[0], { kind: 'agent', act: 'interacted', threads: ['peer', 'root'], paths: ['/root/peer', '/root'] });
  const nested = agentFrame({ rows }, 'id64', '/root/parent');
  assert.deepEqual(nested, { agentId: 'id64', no: 65 });
  assert.equal(agentFrame({ rows }, 'id64').no, 66);
  assert.equal(agentFrame({ rows: [] }, 'legacy').no, 0);
  const stopped = { id: nested.agentId, no: nested.no, status: 'stopped', canResume: true, turnId: 'turn' };
  assert.equal(resumePlan([stopped]).agents[0].no, 65);
});

test('只有明确可操作的当前轮才可单停，等待审批也可以停止', () => {
  assert.ok(canStopAgent(live));
  assert.ok(canStopAgent({ ...live, status: 'waiting' }));
  for (const patch of [{ canStop: false }, { turnId: '' }, { id: '' }, { status: 'stopped' }, { status: 'done' }, { status: 'unknown' }]) {
    assert.equal(canStopAgent({ ...live, ...patch }), false);
  }
  assert.equal(canStopAgent(), false);
});

test('筛选大批次后继续只选失败或已中断项，保留原序号和已完成项，不携带转录', () => {
  const all = bindAgents(Array.from({ length: 1024 }, (_, i) => ({
    id: 'agent' + i, turnId: 'turn' + i, status: 'done', step: { text: 'private' }, canResume: true,
  })));
  all[960].status = 'stopped';
  all[997].status = 'running';
  all[998].status = 'waiting';
  all[999].status = 'unknown';
  Object.assign(all[1000], { status: 'error', canResume: false });
  all[1023].status = 'error';
  const filtered = filterAgents(all, '', 16, '');
  const { agents, targets } = resumePlan(filtered);
  assert.deepEqual(targets.map(a => a.no), [961, 1024]);
  assert.deepEqual(agents[0], { id: 'agent960', no: 961, turnId: 'turn960', status: 'stopped' });
  assert.deepEqual(agents.at(-1), { id: 'agent1023', no: 1024, turnId: 'turn1023', status: 'error' });
  assert.equal(agents.filter(a => a.status === 'done').length, 58);
  assert.equal(agents.length, 62);
  assert.equal(resumePlan(filterAgents(all, '#1024', 0, '')).agents[0].no, 1024);
  assert.equal(agents.some(a => a.no === 1001), false);
  assert.equal(canResumeAgent({ status: 'stopped', id: 'legacy' }), false);
});

test('确认时再次检查原子线程和轮次，拒绝新轮、已完成、不可用及已消失的目标', () => {
  const index = a => new Map([[a.id, a]]);
  const stopped = { ...live, status: 'stopped', canResume: true };
  assert.equal(stillCurrent(index(live), [live], true), true);
  assert.equal(stillCurrent(index({ ...live, status: 'waiting' }), [live], true), true);
  assert.equal(stillCurrent(index({ ...live, turnId: 'new' }), [live], true), false);
  assert.equal(stillCurrent(index(stopped), [stopped], false), true);
  for (const patch of [{ id: 'sibling' }, { status: 'done' }, { status: 'error' }, { turnId: 'new' }, { canResume: false }]) {
    assert.equal(stillCurrent(index({ ...stopped, ...patch }), [stopped], false), false);
  }
  assert.equal(stillCurrent(undefined, [live], true), false);
});

test('子审批独立于主轮，按 qid 去重，切换会话不接收旧卡，指定子线程只处理选中的请求', () => {
  const request = { type: 'perm_request', qid: 'one', sessionId: 'root', codex: { threadId: 'child1', agentPath: '/root/one' } };
  const second = { ...request, type: 'question', qid: 'two', codex: { threadId: 'child2' } };
  const pending = childRequests('root', [request, second, request, null, { ...second, qid: 'other', sessionId: 'other' },
    { ...second, qid: 'parent', codex: { threadId: 'root' } }, { ...second, qid: '' }, { ...second, qid: 'bad', type: 'answer' }]);
  assert.deepEqual(pending.map(a => [a.qid, a.kind, a.agent, a.child]), [
    ['one', 'perm', '/root/one', true], ['two', 'question', 'child2', true],
  ]);
  const thread = { id: 'root', ask: { qid: 'main' } };
  assert.equal(visibleRequest(thread, pending).qid, 'main');
  assert.equal(visibleRequest(thread, pending, 'two').qid, 'two');
  thread.ask = null;
  assert.equal(visibleRequest(thread, pending).qid, 'one');
  assert.equal(visibleRequest(thread, pending.slice(1), 'one').qid, 'two');
  assert.equal(visibleRequest({ id: 'other' }, pending, 'one'), null);
  assert.equal(visibleRequest(thread, []), null);
});

test('一批待批提醒合并查询，已答的旧请求与切换会话前的迟到快照都不再显示', async () => {
  const calls = [], seen = [];
  const source = requestSource('root', () => new Promise(resolve => calls.push(resolve)), data => seen.push(data));
  const stale = { pending: [{ type: 'perm_request', qid: 'q', sessionId: 'root', codex: { threadId: 'child' } }] };
  const pending = source.refresh();
  for (let i = 0; i < 100; i++) source.refresh();
  assert.equal(calls.length, 1);
  calls[0](stale);
  await Promise.resolve();
  assert.equal(calls.length, 2);
  calls[1]({ pending: [] });
  await pending;
  assert.deepEqual(seen, [[]]);
  const next = source.refresh();
  source.close();
  calls[2](stale);
  await next;
  assert.deepEqual(seen, [[]]);
});

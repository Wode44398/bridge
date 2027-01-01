import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveWorkflow } from '../../taskModel.js';
import { asWorkflow, bindAgents, filterAgents, tally, sampleUsage, measuredRate } from './workflow.js';

test('批次由派出顺序决定，状态来自当前线程，筛选不重编号', () => {
  const rows = Array.from({ length: 1024 }, (_, i) => ({
    id: 't-' + i, path: '/root/test-' + i, model: 'm' + (i % 2), createdAt: i + 100, updatedAt: i + 200,
    status: i === 1023 ? 'error' : i > 999 ? 'running' : 'done',
  }));
  const index = new Map([...rows].reverse().map(a => [a.id, a]));
  const list = bindAgents(rows.map(a => ({ id: a.id })), index);
  const tool = asWorkflow(list, 'turn');
  assert.equal(tool.task.status, 'running');
  const { phases, counts } = deriveWorkflow(tool.task.progress);
  assert.equal(phases.length, 16);
  assert.ok(phases.every(p => p.agents.length === 64));
  assert.equal(phases.at(-1).agents.at(-1).agentId, 't-1023');
  assert.deepEqual([counts.total, counts.done, counts.running, counts.error], [1024, 1000, 23, 1]);
  assert.equal(filterAgents(list, '#1024', 16, 'm1')[0].no, 1024);
  assert.equal(filterAgents(list, 'test-1001', 1, '').length, 0);
  assert.equal(filterAgents(list, '', 5, 'm0').length, 32);
});

test('等待、已中断、未知各自独立，不把它们当作失败或完成', () => {
  const list = bindAgents(['waiting','stopped',null,'done'].map((status,i) => ({ status, id:String(i) })), null);
  const tool = asWorkflow(list, 'a');
  assert.equal(tool.task.status, 'running');
  assert.deepEqual(tally(list), { all:4, waiting:1, stopped:1, unknown:1, running:0, error:0, done:1 });
  const { counts } = deriveWorkflow(tool.task.progress);
  assert.equal(counts.done, 1);
  assert.equal(counts.error, 0);
  assert.equal(tool.task.startedAt, 0);
});

test('实际输出增量按采样间隔汇总，忽略首次读取、重置与长时间离线', () => {
  const first = sampleUsage(null, [{id:'a',outputTokens:155},{id:'b',outputTokens:85}], 1000);
  assert.equal(measuredRate([...first.index.values()]), null);
  const rows = [{id:'b',outputTokens:105},{id:'c',outputTokens:800},{id:'a',outputTokens:175}];
  const next = sampleUsage(first, rows, 5000);
  assert.equal(measuredRate(rows), 10);
  assert.equal(sampleUsage(next,[{id:'a',outputTokens:1}],6000).index.get('a').outputRate, 0);
  assert.equal(sampleUsage(next,[{id:'a',outputTokens:810}],21000).index.get('a').outputRate, undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { CodexAppServer } from './codex.mjs';
import { pathsFromText, pathsFromTool } from './agents/codex.mjs';
import { genEmit } from '@bridge/core/runtime/gen.mjs';

test('Astra model/Ultra and Fast reach App Server; disabling Fast overrides an inherited tier', async () => {
  const server = new CodexAppServer();
  const starts = [];
  server.ensureStarted = async () => {};
  server.request = async (method, params) => {
    if (method === 'thread/start') return { thread: { id: 'astra-thread' } };
    assert.equal(method, 'turn/start');
    starts.push(params);
    const id = `turn-${starts.length}`;
    setImmediate(() => server._handleNotification('turn/completed', {
      threadId: params.threadId, turnId: id, turn: { status: 'completed' },
    }));
    return { turn: { id } };
  };
  try {
    const first = await server.runTurn({ message: 'first', model: 'gpt-6-astra', effort: 'ultra', serviceTier: 'priority' });
    const second = await server.runTurn({ message: 'second', threadId: first.threadId, model: 'gpt-6-astra', effort: 'medium' });
    assert.equal(second.status, 'completed');
    assert.deepEqual(starts.map(({ threadId, model, effort, serviceTierForTurn }) => ({ threadId, model, effort, serviceTierForTurn })), [
      { threadId: 'astra-thread', model: 'gpt-6-astra', effort: 'ultra', serviceTierForTurn: 'priority' },
      { threadId: 'astra-thread', model: 'gpt-6-astra', effort: 'medium', serviceTierForTurn: 'default' },
    ]);
  } finally { server.shutdown(); }
});

test('Codex message phases and reasoning parts stay separated', () => {
  const server = new CodexAppServer();
  const seen = [];
  const turn = {
    turnId: 'turn-1',
    aborted: false,
    errorMsg: '',
    registerMessage: (id, phase) => seen.push(['register', id, phase]),
    emitMessage: (id, delta) => seen.push(['message', id, delta]),
    emitCompletedMessage: (id, text, phase) => seen.push(['completed-message', id, text, phase]),
    emitReasoning: (id, index, delta) => seen.push(['reasoning', id, index, delta]),
    emitCompletedReasoning: (id, index, text) => seen.push(['completed-reasoning', id, index, text]),
    finish: (status, error) => seen.push(['finish', status, error]),
  };
  server.turns.set('thread-1', turn);

  server._handleNotification('item/started', {
    threadId: 'thread-1', turnId: 'turn-1',
    item: { id: 'msg-progress', type: 'agentMessage', phase: 'commentary' },
  });
  server._handleNotification('item/agentMessage/delta', {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'msg-progress', delta: '正在检查',
  });
  server._handleNotification('item/reasoning/summaryTextDelta', {
    threadId: 'thread-1', turnId: 'turn-1', itemId: 'reason-1', summaryIndex: 1, delta: '定位原因',
  });
  server._handleNotification('item/completed', {
    threadId: 'thread-1', turnId: 'turn-1',
    item: { id: 'msg-final', type: 'agentMessage', phase: 'final_answer', text: '修复完成' },
  });
  server._handleNotification('turn/completed', {
    threadId: 'thread-1', turnId: 'turn-1', turn: { status: 'completed' },
  });

  assert.deepEqual(seen, [
    ['register', 'msg-progress', 'commentary'],
    ['message', 'msg-progress', '正在检查'],
    ['reasoning', 'reason-1', 1, '定位原因'],
    ['register', 'msg-final', 'final_answer'],
    ['completed-message', 'msg-final', '修复完成', 'final_answer'],
    ['finish', 'completed', ''],
  ]);
});

test('interrupted is a terminal status instead of a successful partial answer', () => {
  const server = new CodexAppServer();
  const terminal = [];
  server.turns.set('thread-2', {
    turnId: 'turn-2', aborted: true, errorMsg: '',
    finish: (status, error) => terminal.push({ status, error }),
  });
  server._handleNotification('turn/completed', {
    threadId: 'thread-2', turnId: 'turn-2', turn: { status: 'interrupted' },
  });
  assert.deepEqual(terminal, [{ status: 'interrupted', error: '' }]);
});

test('artifact discovery ignores command output and bare status-report paths', () => {
  const cwd = path.resolve('fixture-workspace');
  assert.deepEqual(pathsFromTool({
    kind: 'command', status: 'completed', output: 'README.md\nLICENSE.md\nC:\\repo\\report.pdf',
  }, cwd), []);
  assert.deepEqual(pathsFromTool({
    kind: 'file_change', status: 'completed', changes: [{ path: 'README.md' }],
  }, cwd), []);
  assert.deepEqual(pathsFromText('已修改 C:\\repo\\README.md，并检查了 LICENSE.md。', cwd, 'assistant_link'), []);

  assert.deepEqual(pathsFromText('交付物：[报告](out/report.pdf)', cwd, 'assistant_link'), [
    { path: path.resolve(cwd, 'out/report.pdf'), source: 'assistant_link' },
  ]);
});

test('buffer merging never combines distinct process items', () => {
  const gen = { events: [], subscribers: new Set() };
  genEmit(gen, { type: 'reasoning', itemId: 'r1', summaryIndex: 0, text: 'a' });
  genEmit(gen, { type: 'reasoning', itemId: 'r1', summaryIndex: 0, text: 'b' });
  genEmit(gen, { type: 'reasoning', itemId: 'r1', summaryIndex: 1, text: 'c' });
  genEmit(gen, { type: 'commentary', itemId: 'm1', text: 'd' });
  genEmit(gen, { type: 'commentary', itemId: 'm2', text: 'e' });

  assert.deepEqual(gen.events, [
    { type: 'reasoning', itemId: 'r1', summaryIndex: 0, text: 'ab' },
    { type: 'reasoning', itemId: 'r1', summaryIndex: 1, text: 'c' },
    { type: 'commentary', itemId: 'm1', text: 'd' },
    { type: 'commentary', itemId: 'm2', text: 'e' },
  ]);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mediaSaysAll, rangeOf, seenDescriptor, seenGallery, seenItems, seenOfMessages, seenOfTools } from './seen.js';
import { applyAgyStreamEvent, createEmptyAssistantTurn, normalizeHistoryMessages } from './logic.js';
import { buildActivityTimeline } from './workspace-logic.js';

const SID = 's1';
const BRAIN = 'C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\s1\\.system_generated\\logs\\media\\';
const read = (id, file, seen, more = {}) => ({
  toolCallId: id, name: 'read_file', kind: 'read', status: 'completed', args: { Path: file, toolSummary: 'x', ...more }, locations: [{ path: file }],
  output: 'Showing binary file of type image/png', ...(seen ? { seen } : {}),
});
const shot = (n, mime = 'image/png', at = 1000) => [{ path: `${BRAIN}step_${n}_media_0.${mime.split('/')[1]}`, mime, at }];

test('看过的条目：内容取存下来的那一份，名字与位置取来处', () => {
  const [it] = seenItems(read('a', 'E:\\p\\海报.png', shot(3, 'image/jpeg')), SID);
  assert.equal(it.name, '海报.png');
  assert.equal(it.src, 'E:\\p\\海报.png');
  assert.equal(it.kind, 'image');
  assert.match(it.path, /step_3_media_0\.jpeg$/);
  const d = seenDescriptor(it);
  assert.deepEqual([d.origin, d.id, d.path, d.srcPath, d.name, d.v], ['agy', SID, it.path, it.src, '海报.png', 1000]);
});

test('截图没有来处，按时刻起名；一步几张各有各的名字', () => {
  const tool = { toolCallId: 'b', name: 'mcp_bridge_browser', kind: 'browser', status: 'completed', args: { action: 'screenshot' }, seen: [...shot(4), ...shot(5)] };
  const items = seenItems(tool, SID);
  assert.deepEqual(items.map((x) => x.src), ['', '']);
  assert.match(items[0].name, /^截图 \d{6}\.png$/);
  assert.match(items[1].name, /^截图 \d{6}-2\.png$/);
  assert.equal(mediaSaysAll(tool, items), false, '截图那一步的参数和返回照常显示');
});

test('服务端没给时：读的是媒体文件先用原文件，读代码、没读完、相对路径的都没有', () => {
  assert.equal(seenItems(read('a', 'E:\\p\\a.wav'), SID)[0].path, 'E:\\p\\a.wav');
  assert.equal(seenItems(read('a', 'E:\\p\\a.wav'), SID)[0].kind, 'audio');
  assert.deepEqual(seenItems(read('a', 'E:\\p\\a.js'), SID), []);
  assert.deepEqual(seenItems({ ...read('a', 'E:\\p\\a.png'), status: 'in_progress' }, SID), []);
  assert.deepEqual(seenItems({ ...read('a', 'E:\\p\\a.png'), completedAt: 123 }, SID), [], '正在跑的一轮等服务端补');
  assert.deepEqual(seenItems({ ...read('a', 'a.png'), locations: [] }, SID), []);
  assert.deepEqual(seenItems(read('a', 'E:\\p\\a.png', shot(1)), ''), []);
  assert.deepEqual(seenItems(null, SID), []);
});

test('只看了一段时写出是哪一段', () => {
  assert.equal(rangeOf(read('v', 'a.mp4', null, { VideoOptions: { StartTime: 1000, EndTime: 4000 } })), '0:01–0:04');
  assert.equal(rangeOf(read('v', 'a.wav', null, { AudioOptions: { StartTime: 0, EndTime: 3_725_000 } })), '0:00–1:02:05');
  assert.equal(rangeOf(read('v', 'a.mp4', null, { VideoOptions: { FPS: 4 } })), '');
});

test('画廊只收图片、按先后、同一份不重复；视频音频单独打开', () => {
  const a = read('a', 'E:\\p\\a.png', shot(1));
  const v = read('b', 'E:\\p\\b.mp4', [{ path: BRAIN + 'step_2_media_0.mp4', mime: 'video/mp4', at: 1 }]);
  const all = seenOfTools([a, v, read('c', 'E:\\p\\c.png', shot(3)), a], SID);
  assert.deepEqual(all.map((x) => x.name), ['a.png', 'b.mp4', 'c.png']);
  const g = seenGallery(all[2], all);
  assert.deepEqual([g.items.length, g.index], [2, 1]);
  assert.deepEqual([seenGallery(all[1], all).items.length, seenGallery(all[1], all).index], [1, 0]);
  assert.equal(seenGallery(all[0], []).items.length, 1);
});

test('实时补来的一条只加内容，不动步骤的状态与返回；重开会话、活动面板都带着', () => {
  const turn = createEmptyAssistantTurn({ sessionId: SID });
  const { seen: _s, ...tool } = read('a', 'E:\\p\\a.png');
  applyAgyStreamEvent(turn, { type: 'tool', tool });
  applyAgyStreamEvent(turn, { type: 'tool-update', tool: { toolCallId: 'a', seen: shot(1) } });
  assert.equal(turn.toolsById.a.status, 'completed');
  assert.equal(turn.toolsById.a.output, tool.output);
  assert.equal(seenOfMessages([turn], SID).length, 1);

  const hist = normalizeHistoryMessages([{ role: 'assistant', text: '', blocks: [{ type: 'tool', tool: read('a', 'E:\\p\\a.png', shot(1)) }] }], SID);
  assert.match(seenOfMessages(hist, SID)[0].path, /step_1/);
  assert.equal(buildActivityTimeline(hist, 'E:\\p', SID).items[0].seen.length, 1);
});

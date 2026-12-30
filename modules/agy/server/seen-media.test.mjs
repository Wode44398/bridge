import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSeenMedia, makeSeenWatch, seenOf } from './seen-media.mjs';
import { readDiskSessionHistory } from './disk-history.mjs';
import { reconstructHistoryMessages } from './events.mjs';
import { readSubagentTranscript, stepsToAcpUpdates } from './subagents.mjs';
import { outlineOf } from './session-views.mjs';
import { wireTool } from './session-page.mjs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'bridge-agy-seen-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const SID = '11111111-2222-3333-4444-555555555555';
const uriOf = (brain, n, ext) => 'file:///' + path.join(brain, '.system_generated', 'logs', 'media', `step_${n}_media_0.${ext}`).replace(/\\/g, '/').replace(/^\//, '');

function setup(name) {
  const dataDir = path.join(tmp, name);
  const brain = path.join(dataDir, 'brain', SID);
  const logs = path.join(brain, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const file = path.join(logs, 'transcript_full.jsonl');
  const add = (...steps) => appendFileSync(file, steps.map((s) => JSON.stringify(s) + '\n').join(''));
  return { dataDir, brain, file, add };
}
const ask = (i, ...calls) => ({ step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: calls });
const got = (i, media, content = 'ok') => ({ step_index: i, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-30T01:00:00Z', content, ...(media ? { media } : {}) });
const user = (i, text) => ({ step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
const liveTool = (id, name, args, status = 'completed') => ({ type: status === 'completed' ? 'tool-update' : 'tool', tool: { toolCallId: id, name, args, status } });

test('历史：每次调用带上送给模型的那几份媒体，并行调用不串；没有媒体的不带', () => {
  const { dataDir, brain, add } = setup('hist');
  add(
    user(0, '看两张图'),
    ask(1, { name: 'read_file', args: { Path: 'C:\\p\\a.png' } }, { name: 'run_command', args: { CommandLine: 'dir' } }, { name: 'read_file', args: { Path: 'C:\\p\\b.wav' } }),
    got(2, [{ mime_type: 'image/png', uri: uriOf(brain, 2, 'png') }]),
    got(3, null),
    got(4, [{ mime_type: 'audio/wav', uri: uriOf(brain, 4, 'wav') }]),
    { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '看完了' },
  );
  const { messages } = reconstructHistoryMessages(readDiskSessionHistory(dataDir, SID).updates);
  const [img, cmd, wav] = messages[1].tools;
  assert.equal(img.seen.length, 1);
  assert.equal(path.basename(img.seen[0].path), 'step_2_media_0.png');
  assert.equal(img.seen[0].mime, 'image/png');
  assert.equal(img.seen[0].at, Date.parse('2026-12-30T01:00:00Z'));
  assert.equal(cmd.seen, undefined);
  assert.equal(path.basename(wav.seen[0].path), 'step_4_media_0.wav');
  // 出网瘦身与活动概要都不能把它丢掉
  assert.deepEqual(wireTool(img, { paged: true }).seen, img.seen);
  assert.deepEqual(outlineOf(messages).messages[0].blocks[0].tool.seen, img.seen);
});

test('后台唤醒那条路与子代理转录同样带上', () => {
  const { dataDir, brain, add } = setup('sub');
  const media = [{ mime_type: 'image/png', uri: uriOf(brain, 1, 'png') }];
  const r = stepsToAcpUpdates([ask(0, { name: 'read_file', args: { Path: '/p/a.png' } }), got(1, media)], SID);
  assert.equal(r.updates.at(-1).params.update.seen.length, 1);
  assert.equal(r.events.at(-1).tool.seen.length, 1);

  const kid = '99999999-2222-3333-4444-555555555555';
  const sys = path.join(brain, '.system_generated', 'subagents');
  mkdirSync(sys, { recursive: true });
  writeFileSync(path.join(sys, kid + '.json'), JSON.stringify({ conversationId: kid, subagentDescriptor: { typeName: 'research', role: 'R' }, state: 'SUBAGENT_STATE_ALIVE' }));
  add(user(0, 'x'), ask(1, { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'p' } }), got(2, null, kid));
  const kidLogs = path.join(dataDir, 'brain', kid, '.system_generated', 'logs');
  mkdirSync(kidLogs, { recursive: true });
  writeFileSync(path.join(kidLogs, 'transcript_full.jsonl'), [user(0, 'p'), ask(1, { name: 'read_file', args: { Path: '/p/a.png' } }), got(2, media)].map((s) => JSON.stringify(s) + '\n').join(''));
  const tr = readSubagentTranscript(dataDir, SID, kid);
  assert.equal(tr.entries.find((e) => e.kind === 'tools').tools[0].seen.length, 1);
});

test('实时：做完后从转录补上，每次调用只报一次；同样参数读两遍按先后对', async () => {
  const { dataDir, brain, add } = setup('live');
  add(user(0, '旧的一轮'), ask(1, { name: 'read_file', args: { Path: 'C:\\p\\a.png' } }), got(2, [{ mime_type: 'image/png', uri: uriOf(brain, 2, 'png') }]));
  const out = [];
  const w = makeSeenWatch({ dataDir, sessionId: SID, onSeen: (id, seen) => out.push([id, path.basename(seen[0].path)]), delays: [30, 80] });
  const args = { Path: 'C:\\p\\a.png', toolSummary: 'Read' };
  for (const id of ['c1', 'c2']) { w.note(liveTool(id, 'read_file', args, 'in_progress')); w.note(liveTool(id, 'read_file', args)); }
  w.note(liveTool('c3', 'read_file', { Path: 'C:\\p\\code.js' }));
  // agy 先发完成事件，转录晚一点才写
  add(user(3, '新的一轮'), ask(4, { name: 'read_file', args: { Path: 'C:\\p\\a.png' } }, { name: 'read_file', args: { Path: 'C:\\p\\code.js' } }, { name: 'read_file', args: { Path: 'C:\\p\\a.png' } }),
    got(5, [{ mime_type: 'image/png', uri: uriOf(brain, 5, 'png') }]), got(6, null), got(7, [{ mime_type: 'image/png', uri: uriOf(brain, 7, 'png') }]));
  await new Promise((r) => setTimeout(r, 160));
  assert.deepEqual(out, [['c1', 'step_5_media_0.png'], ['c2', 'step_7_media_0.png']]);
  w.flush();
  assert.equal(out.length, 2);
  w.close();
});

test('实时：半行留到写完再读；经 call_mcp_tool 调的 bridge 工具按直调对；收尾 flush 补最后一步', () => {
  const { dataDir, brain, file, add } = setup('live2');
  const out = [];
  const w = makeSeenWatch({ dataDir, sessionId: SID, onSeen: (id, seen) => out.push([id, seen.length]), delays: [] });
  w.note(liveTool('s1', 'mcp_bridge_browser', { action: 'screenshot' }));
  add(ask(0, { name: 'call_mcp_tool', args: { ServerName: 'bridge', ToolName: 'browser', Arguments: { action: 'screenshot' }, toolSummary: 'shot' } }));
  const line = JSON.stringify(got(1, [{ mime_type: 'image/png', uri: uriOf(brain, 1, 'png') }, { mime_type: 'image/png', uri: uriOf(brain, 1, 'png') }])) + '\n';
  appendFileSync(file, line.slice(0, 40));
  w.flush();
  assert.deepEqual(out, []);
  appendFileSync(file, line.slice(40));
  w.flush();
  assert.deepEqual(out, [['s1', 2]]);
  w.close();
  w.flush();
});

test('实时：被插话打断、没有结果的调用不占后面同参数那几次的位置；失败的对失败的', () => {
  const { dataDir, brain, add } = setup('live3');
  const out = [];
  const w = makeSeenWatch({ dataDir, sessionId: SID, onSeen: (id, seen) => out.push([id, path.basename(seen[0].path)]), delays: [] });
  const call = { name: 'mcp_bridge_browser', args: { action: 'screenshot' } };
  const png = (n) => [{ mime_type: 'image/png', uri: uriOf(brain, n, 'png') }];
  w.note(liveTool('a', call.name, call.args, 'in_progress'));
  w.note(liveTool('x', call.name, call.args, 'failed'));
  for (const id of ['b', 'c']) w.note(liveTool(id, call.name, call.args));
  add(ask(0, call), user(1, '插一句'), ask(2, call), { ...got(3, null), status: 'ERROR', error: '超时' }, ask(4, call), got(5, png(5)), ask(6, call), got(7, png(7)));
  w.flush();
  assert.deepEqual(out, [['b', 'step_5_media_0.png'], ['c', 'step_7_media_0.png']]);
  w.close();
});

test('只放行送给模型的媒体，agy 的其他内部记录与别的会话一律不算', () => {
  const brain = path.join(tmp, 'brain', SID);
  const touch = (f) => { mkdirSync(path.dirname(f), { recursive: true }); writeFileSync(f, 'x'); return f; };
  const inside = (...p) => touch(path.join(brain, '.system_generated', ...p));
  assert.ok(isSeenMedia(inside('logs', 'media', 'step_24_media_0.png'), brain));
  assert.ok(isSeenMedia(inside('steps', '71', 'media_0.png'), brain));
  for (const f of [
    inside('logs', 'transcript_full.jsonl'), inside('messages', 'read.json'), inside('logs', 'media', 'notes.png'),
    inside('logs', 'media', 'step_1_media_0.json'), inside('steps', '71', 'output.txt'), inside('logs', 'media', 'sub', 'step_1_media_0.png'),
    touch(path.join(tmp, 'brain', 'other', '.system_generated', 'logs', 'media', 'step_1_media_0.png')),
  ]) assert.equal(isSeenMedia(f, brain), false, f);
  assert.equal(isSeenMedia(inside('steps', '1', 'media_0.png'), ''), false);
  assert.deepEqual(seenOf({ media: 'x' }), []);
  assert.deepEqual(seenOf(null), []);
});

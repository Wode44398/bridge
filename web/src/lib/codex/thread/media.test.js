import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, newTurn, turnFromHistory } from '../turns.js';
import { outsOfRow, turnSegments } from './timeline.js';
import { inlinePaths, toolView } from './words.js';
import { activityGroups } from './activity.js';

const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const start = (id, tool = 'generate_image') => ({
  type: 'tool', tool: { kind: 'bridge_tool', id, namespace: 'bridge_media', tool, status: 'inProgress', args: { prompt: id } },
});
const result = (id, text, success = true, tool) => ({
  type: 'tool', tool: { ...start(id, tool).tool, status: 'completed', success, text },
});
const frame = (type, id, callId, extra = {}) => ({ type, id, callId, kind: 'image', ...extra });
const outputs = (turn) => turnSegments(turn.rows).flatMap((s) => s.outs || []).map((o) => o.seg);
const live = () => newTurn({ live: true });

test('生成进度只前进，成功原地替换，摘要截短、多件和重放均不重复', () => {
  const turn = live();
  applyEvent(turn, start('c'));
  applyEvent(turn, frame('gen_media_start', a, 'c'));
  const row = turn.rows[0], seg = outsOfRow(row)[0].seg;
  assert.equal(seg.status, 'generating');
  assert.equal(activityGroups(turn.rows, true)[0].steps, undefined);
  for (const elapsed of [9, 3]) applyEvent(turn, frame('gen_media_progress', a, 'c', { elapsed }));
  assert.equal(seg.elapsed, 9);
  applyEvent(turn, frame('gen_media', a, 'c', { prompt: '完整提示词', ext: 'JPG' }));
  applyEvent(turn, frame('gen_media_start', b, 'c'));
  applyEvent(turn, frame('gen_media', b, 'c', { ext: 'png' }));
  for (let i = 0; i < 2; i++) applyEvent(turn, result('c', '/media/' + a + '.jpg\n…'));
  applyEvent(turn, frame('gen_media_start', a, 'c'));
  applyEvent(turn, frame('gen_media_progress', a, 'c', { elapsed: 88 }));
  applyEvent(turn, { type: 'done' });
  assert.equal(turn.rows.length, 1);
  assert.equal(outsOfRow(row)[0].seg, seg);
  assert.deepEqual(outputs(turn).map((s) => [s.id, s.status, s.ext]), [[a, 'ready', 'jpg'], [b, 'ready', 'png']]);
  assert.equal(seg.prompt, '完整提示词');
  assert.equal(seg.elapsed, 9);
  assert.equal(toolView(row).verb, '已生成 2 张图片');
  assert.ok(inlinePaths(turn.rows).has('/media/' + a + '.jpg'));
});

test('并行同类生成按调用编号匹配，跨插话留在原位，延迟帧不切断回答', () => {
  const turn = live();
  for (const ev of [
    start('one'), { type: 'steer', id: 'user', text: '再来一张' }, start('two'),
    frame('gen_media_start', b, 'two'), frame('gen_media_progress', a, 'one', { elapsed: 5 }),
    { type: 'text', itemId: 'final', text: '回答' },
    frame('gen_media', b, 'two'), frame('gen_media', a, 'one'),
    result('two', b + '.png'), result('one', a + '.png'),
  ]) applyEvent(turn, ev);
  assert.deepEqual(turnSegments(turn.rows).map((s) => s.outs?.[0]?.seg.id || s.row.id), [a, 'user', b]);
  assert.equal(turn.answer, '回答');
  assert.equal(turn.status, 'write');
});

test('旧帧、缺失开始帧和工具行晚到时仍只留一份作品；回执能补上缺失的完成帧', () => {
  const turn = live();
  applyEvent(turn, frame('gen_media', a, undefined, { ext: 'jpg' }));
  assert.equal(outputs(turn)[0].id, a);
  applyEvent(turn, result('one', a + '.jpg'));
  applyEvent(turn, frame('gen_media_start', b, 'two'));
  applyEvent(turn, start('two'));
  applyEvent(turn, result('two', b + '.png'));
  assert.equal(turn.rows.length, 2);
  assert.deepEqual(turn.rows.flatMap(outsOfRow).map((o) => [o.seg.id, o.seg.status]), [[a, 'ready'], [b, 'ready']]);
  applyEvent(turn, start('speech', 'generate_speech'));
  applyEvent(turn, frame('gen_media_start', 's', undefined, { kind: 'audio' }));
  applyEvent(turn, frame('gen_media', 's', undefined, { kind: 'audio', ext: 'wav', prompt: '你好' }));
  assert.equal(turn.rows.length, 3);
  assert.equal(outputs(turn)[2].mediaKind, 'audio');
});

test('错误帧原地替换进度，失败回执里的素材不当产物；中断时不残留生成状态', () => {
  const turn = live();
  applyEvent(turn, start('c'));
  applyEvent(turn, frame('gen_media_start', a, 'c'));
  applyEvent(turn, frame('gen_media_error', a, 'c', { message: '素材不存在' }));
  applyEvent(turn, result('c', '素材不存在 /media/' + b + '.png', false));
  assert.deepEqual(outputs(turn).map((s) => [s.status, s.error]), [['error', '素材不存在']]);
  assert.equal(toolView(turn.rows[0]).verb, '生成失败');
  applyEvent(turn, start('m', 'generate_music'));
  applyEvent(turn, frame('gen_media_start', b, 'm', { kind: 'music' }));
  applyEvent(turn, { type: 'interrupted' });
  assert.equal(outputs(turn).length, 1);
  assert.equal(toolView(turn.rows.at(-1)).verb, '已停止生成');
});

test('历史按作品去重，失败只显示一条原因，自带生图与普通文件继续走原有展示', () => {
  const receipt = (id, text, success = true) => ({
    type: 'dynamicToolCall', id, namespace: 'bridge_media', tool: 'generate_video', status: 'completed',
    success, contentItems: [{ type: 'inputText', text }],
  });
  const turn = turnFromHistory({ id: 't', status: 'completed', items: [
    receipt('one', a + '.mp4\n' + a + '.mp4'), { type: 'agentMessage', id: 'msg', phase: 'partial_answer', text: '第一版' },
    receipt('two', a.toUpperCase() + '.mp4'), receipt('err', '参考素材不存在 ' + b + '.mp4', false),
    receipt('file', '保存到 /tmp/video.mp4'), { type: 'imageGeneration', id: 'g', status: 'completed', savedPath: '/tmp/a.png' },
  ] });
  const outs = turnSegments(turn.rows).flatMap((s) => s.outs || []);
  assert.deepEqual(outs.map((o) => o.type), ['media', 'media', 'file', 'gen']);
  assert.equal(outs[0].seg.mediaKind, 'video');
  assert.equal(outs[1].seg.status, 'error');
  assert.match(outs[1].seg.error, /参考素材不存在/);
});

test('进度与完成只带作品编号时沿用开始帧的类型，独立截图与 Studio 图片不会认错行', () => {
  const turn = live();
  applyEvent(turn, start('c'));
  applyEvent(turn, frame('gen_media_start', a, 'c'));
  applyEvent(turn, { type: 'gen_media_progress', id: a, elapsed: 7 });
  const dataUrl = 'data:image/jpeg;base64,AQID';
  applyEvent(turn, frame('gen_media_start', 'shot-12'));
  applyEvent(turn, { type: 'gen_media', id: 'shot-12', dataUrl });
  applyEvent(turn, { type: 'gen_media', id: a, ext: 'jpg' });
  assert.deepEqual(outputs(turn).map((s) => [s.id, s.status, s.elapsed, s.dataUrl]), [
    [a, 'ready', 7, null], ['shot-12', 'ready', 0, dataUrl],
  ]);
});

test('历史中断时保留停止状态，回执先到再补发错误帧也不重复', () => {
  const past = turnFromHistory({ id: 't', status: 'interrupted', items: [
    { type: 'dynamicToolCall', id: 'c', namespace: 'bridge_media', tool: 'generate_image', status: 'inProgress' },
  ] });
  assert.equal(past.rows[0].status, 'stop');
  assert.deepEqual(outputs(past), []);
  const turn = live();
  applyEvent(turn, result('c', '缺少素材', false));
  applyEvent(turn, frame('gen_media_error', a, 'c', { message: '缺少素材' }));
  assert.equal(outputs(turn).length, 1);
});

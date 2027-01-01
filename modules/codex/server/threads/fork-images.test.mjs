import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cx-fork-images-')));
Object.assign(process.env, { BRIDGE_DATA_ROOT: root, BRIDGE_USERS_ROOT: path.join(root, 'users'), CODEX_HOME: path.join(root, 'local') });
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const { copyForkImages, rewriteForkItems } = await import('./fork-images.mjs');
const { claimThread, forgetThread } = await import('../ownership.mjs');
const hist = await import('../codex-history.mjs');
const { generatedDir } = await import('../agents/codex/artifacts.mjs');

const ctx = { kind: 'user', key: 'u:lin', user: 'lin', codexHist: path.join(root, 'history') };
const put = (file, data) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, data); return file; };
const picture = (home, id, name = 'exec-a.png') => path.join(generatedDir(home, id), name);
function original() {
  const sessionId = randomUUID(), home = path.join(root, sessionId);
  mkdirSync(home);
  assert.ok(hist.ensureConversation(sessionId, ctx.codexHist));
  assert.ok(claimThread(ctx, sessionId, 'cx-shared'));
  return { sessionId, home, meta: {} };
}

test('升级分支带走本号和本人迁移目录中的图片，删掉源会话后侧车、原生分页与再次升级仍可用', async () => {
  const src = original(), { sessionId, home } = src, id = randomUUID();
  const local = put(picture(home, sessionId), 'first');
  const moved = path.join(root, 'codex/orphans/moved-lin');
  put(picture(moved, sessionId, 'exec-b.webp'), 'second');
  put(picture(path.join(root, 'codex/orphans/moved-zhou'), sessionId, 'foreign.png'), 'other');
  put(picture(home, sessionId, 'internal.json'), 'meta');
  const historical = 'C:/old/generated_images/' + sessionId + '/exec-b.webp';
  const attachments = [{ path: local, kind: 'image' }, { path: historical }, { path: '/work/exec-a.png' }];
  hist.appendTurn(sessionId, '画图', '回复', ctx.codexHist, { assistantAttachments: attachments });
  const images = await copyForkImages(ctx, src, id);
  assert.deepEqual(readdirSync(generatedDir(home, id)).sort(), ['exec-a.png', 'exec-b.webp']);
  assert.ok(hist.ensureConversation(id, ctx.codexHist, { parentId: sessionId }));
  assert.ok(hist.copyTurns(sessionId, id, ctx.codexHist, images.rewriteTurns));
  assert.ok(hist.hasForkHistory(sessionId, id, ctx.codexHist));
  assert.ok(claimThread(ctx, id, 'cx-shared'));
  assert.deepEqual(hist.loadConversation(sessionId, ctx.codexHist, { home: null }).messages.at(-1).attachments, attachments);
  hist.removeConversation(sessionId, ctx.codexHist);
  forgetThread(sessionId);
  for (const dir of [home, moved]) rmSync(generatedDir(dir, sessionId), { recursive: true });
  const a = picture(home, id), b = picture(home, id, 'exec-b.webp');
  assert.equal(readFileSync(a, 'utf8'), 'first');
  assert.equal(readFileSync(b, 'utf8'), 'second');
  assert.deepEqual(hist.loadConversation(id, ctx.codexHist, { home }).messages.at(-1).attachments,
    [{ path: a, kind: 'image' }, { path: b }, { path: '/work/exec-a.png' }]);
  const items = [{ type: 'imageGeneration', savedPath: local }, { type: 'imageGeneration', path: historical }, { type: 'imageView', path: local }];
  const fork = { home, sessionId: id, meta: { parentId: sessionId } };
  assert.deepEqual(await rewriteForkItems(ctx, fork, items), [
    { type: 'imageGeneration', savedPath: a }, { type: 'imageGeneration', path: b }, items[2],
  ]);
  const next = randomUUID();
  await copyForkImages(ctx, fork, next);
  assert.ok(hist.ensureConversation(next, ctx.codexHist, { parentId: id }));
  assert.ok(claimThread(ctx, next, 'cx-shared'));
  const second = await rewriteForkItems(ctx, { home, sessionId: next, meta: { parentId: id } }, items);
  assert.equal(second[0].savedPath, picture(home, next));
  assert.equal(items[0].savedPath, local);
});

test('不采信伪造侧车、任意附件、父会话目录链接和硬链接', async () => {
  const src = original(), { sessionId, home } = src, id = randomUUID();
  const outsider = { ...ctx, key: 'u:zhou', user: 'zhou' };
  const outside = put(path.join(root, 'outside', 'other.png'), 'private');
  hist.appendTurn(sessionId, '问', '答', ctx.codexHist, { assistantAttachments: [{ path: outside }] });
  assert.equal(await copyForkImages(ctx, src, id), null);
  await assert.rejects(copyForkImages(outsider, src, id), { status: 409 });
  await assert.rejects(copyForkImages(ctx, src, '../elsewhere'), { status: 409 });
  mkdirSync(path.join(home, 'generated_images'));
  const dir = generatedDir(home, sessionId);
  symlinkSync(path.dirname(outside), dir, 'junction');
  await assert.rejects(copyForkImages(ctx, src, id), { status: 409 });
  assert.equal(existsSync(generatedDir(home, id)), false);
  rmSync(dir);
  put(picture(home, sessionId), 'ok');
  linkSync(outside, picture(home, sessionId, 'hard.png'));
  if (process.platform !== 'win32') symlinkSync(outside, picture(home, sessionId, 'link.png'));
  const images = await copyForkImages(ctx, src, id);
  assert.deepEqual(readdirSync(generatedDir(home, id)), ['exec-a.png']);
  await images.undo();
  assert.equal(existsSync(generatedDir(home, id)), false);
  assert.equal(readFileSync(outside, 'utf8'), 'private');
});

test('不覆盖现有分支，回滚仅移除本次创建且未被替换的图片', async () => {
  const src = original(), { sessionId, home } = src, id = randomUUID();
  put(picture(home, sessionId), 'original');
  put(picture(home, sessionId, 'exec-b.png'), 'remove');
  put(picture(home, sessionId, 'exec-c.png'), 'old');
  const images = await copyForkImages(ctx, src, id);
  await assert.rejects(copyForkImages(ctx, src, id), { code: 'EEXIST' });
  renameSync(picture(home, id), picture(home, id, 'renamed.png'));
  put(picture(home, id), 'replacement');
  put(picture(home, id, 'exec-c.png'), 'edited');
  await images.undo();
  await images.undo();
  assert.equal(readFileSync(picture(home, id), 'utf8'), 'replacement');
  assert.equal(readFileSync(picture(home, sessionId), 'utf8'), 'original');
  assert.deepEqual(readdirSync(generatedDir(home, id)).sort(), ['exec-a.png', 'exec-c.png', 'renamed.png']);
});

test('沙箱成员换号后从本人的旧账号取图，回滚不穿过被替换的目标目录', async t => {
  const { _forceBoxForTest } = await import('@bridge/core/runtime/member-box.mjs');
  const { seatHome, seatOrphans } = await import('../member/seats.mjs');
  _forceBoxForTest(true);
  t.after(() => _forceBoxForTest(null));
  const src = original(), { sessionId } = src, id = randomUUID();
  src.home = seatHome('lin', 'cx-shared');
  assert.ok(src.home.startsWith(root + path.sep));
  mkdirSync(src.home, { recursive: true });
  put(picture(seatHome('lin', 'cx-previous'), sessionId), 'previous');
  put(picture(seatOrphans('lin', 'cx-deleted'), sessionId, 'exec-b.png'), 'orphan');
  put(picture(seatHome('zhou', 'cx-previous'), sessionId, 'other.png'), 'foreign');
  const images = await copyForkImages(ctx, src, id);
  const dir = generatedDir(src.home, id);
  assert.deepEqual(readdirSync(dir).sort(), ['exec-a.png', 'exec-b.png']);
  const moved = dir + '-moved';
  renameSync(dir, moved);
  symlinkSync(moved, dir, 'junction');
  await images.undo();
  assert.equal(readFileSync(picture(src.home, id), 'utf8'), 'previous');
  assert.equal(readFileSync(picture(src.home, id, 'exec-b.png'), 'utf8'), 'orphan');
});

test('成员单张过大或跨账号合计超出 256 MiB，保留原图，不创建分支目录', async () => {
  const src = original(), { home, sessionId } = src, id = randomUUID();
  const file = put(picture(home, sessionId), '');
  const max = 256 << 20;
  truncateSync(file, max + 1);
  await assert.rejects(copyForkImages(ctx, src, id), { status: 413, code: 'fork-image-limit' });
  assert.equal(statSync(file).size, max + 1);
  truncateSync(file, max);
  put(picture(path.join(root, 'codex/orphans/moved-lin'), sessionId, 'extra.webp'), '1');
  await assert.rejects(copyForkImages(ctx, src, id), { status: 413, code: 'fork-image-limit' });
  assert.equal(statSync(file).size, max);
  assert.equal(existsSync(generatedDir(home, id)), false);
});

test('成员图片数量上限也计入空文件，超限仍可读原历史', async () => {
  const src = original(), { home, sessionId } = src, id = randomUUID();
  for (let i = 0; i < 513; i++) put(picture(home, sessionId, i + '.png'), '');
  await assert.rejects(copyForkImages(ctx, src, id), { status: 413, code: 'fork-image-limit' });
  assert.equal(existsSync(generatedDir(home, id)), false);
  assert.equal(readdirSync(generatedDir(home, sessionId)).length, 513);
  const item = { type: 'imageGeneration', savedPath: picture(home, randomUUID(), '512.png') };
  const [actual] = await rewriteForkItems(ctx, { ...src, meta: { parentId: randomUUID() } }, [item]);
  assert.equal(actual.savedPath, picture(home, sessionId, '512.png'));
});

test('源图打开后增长时最多读取核定的长度，拒绝交付残图并清理副本', async t => {
  const src = original(), { home, sessionId } = src, id = randomUUID();
  const file = put(picture(home, sessionId), 'first');
  const handle = await open(file);
  const proto = Object.getPrototypeOf(handle), stream = proto.createReadStream;
  await handle.close();
  // 分别在复核文件大小之前和之后追加，两个时机都不能扩展初次计入总量的长度。
  const stat = proto.stat;
  t.mock.method(proto, 'stat', function (opts) {
    appendFileSync(file, '-new');
    return stat.call(this, opts);
  }, { times: 1 });
  await assert.rejects(copyForkImages(ctx, src, id), { status: 409 });
  assert.equal(readFileSync(file, 'utf8'), 'first-new');
  assert.equal(existsSync(generatedDir(home, id)), false);
  let read = 0;
  t.mock.method(proto, 'createReadStream', function (opts) {
    appendFileSync(file, '-more');
    const input = stream.call(this, opts);
    input.on('data', chunk => { read += chunk.length; });
    return input;
  }, { times: 1 });
  await assert.rejects(copyForkImages(ctx, src, id), { status: 409 });
  assert.equal(read, 9);
  assert.equal(readFileSync(file, 'utf8'), 'first-new-more');
  assert.equal(existsSync(generatedDir(home, id)), false);
});

// i18n-ignore-file：正式 Svelte 模块配模拟的上传接口、存储和发送回执。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';

const root = mkdtempSync(join(tmpdir(), 'codex-drafts-'));
after(() => rmSync(root, { recursive: true, force: true }));
const load = name => import(pathToFileURL(join(root, name)).href);
function put(name, source) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  let code = source ?? readFileSync(new URL('../../' + name, import.meta.url), 'utf8');
  if (name.endsWith('.svelte.js')) {
    const js = compileModule(code, { filename: name, generate: 'client' }).js;
    code = js.code.replaceAll('svelte/internal/client', import.meta.resolve('svelte/internal/client'))
      .replaceAll("'svelte'", "'" + new URL('index-client.js', import.meta.resolve('svelte')).href + "'");
  }
  writeFileSync(path, code);
}
put('package.json', '{"type":"module"}');
for (const name of ['accountVault.js', 'fileKinds.js', 'chatRefName.js', 'sessionRef.svelte.js', 'codex/store/state.svelte.js',
  'codex/chrome/sideDnd.svelte.js', 'codex/page/drop.js', 'codex/composer/draft-storage.js', 'codex/composer/drafts.svelte.js',
  'codex/composer/atts.svelte.js', 'codex/composer/submit.js']) put(name);
put('store.js', [
  'export const db = new Map(), reads = [], storage = {limit: Infinity};',
  'export function storeGet(k) { reads.push(k); return db.get(k); }',
  'export function storeSet(k,v) { if (v === null) db.delete(k); else if (v.length <= storage.limit) db.set(k,v); }',
].join('\n'));
put('api.js', 'export const api = {};');
put('fileDrag.js', 'export const WS_FILE = "ws", dtHasWsFiles = () => false, wsDescriptorFrom = () => null;');
put('i18n.js', 'export const t = String, tr = String;');
put('state.svelte.js', 'export const me = $state({kind:"user",uid:"u1",user:"one"});');
put('serverProfiles.js', 'export const cacheNamespace = () => "test";');
put('dragdrop.svelte.js', 'export const beginDrag = () => {}, drag = {}, dragScrollGuard = beginDrag, dragShown = beginDrag, dropToast = beginDrag, makeHold = beginDrag;');
put('preview.svelte.js', 'export const codexArtifactUrl = (_,p) => p + "?token=secret", openPreview = () => {}, preview = $state({items:[]});');
put('codex/store.svelte.js', [
  'import {current,codex,threadOf} from "./store/state.svelte.js"; export {current,codex};',
  'export async function openThread(id) { threadOf(id); codex.sessionId = id; await result.history; }',
  'export const errText = e => e.message, calls = [], result = {};',
  'export function send(text, o) { calls.push({text,...o}); return result.send ?? true; }',
  'export function enqueue(text, o) { calls.push({text,...o}); return result.queue ?? true; }',
].join('\n'));

globalThis.window = new EventTarget();
globalThis.document = new EventTarget();
const { codex, current, threadOf, blankThread, NEW } = await load('codex/store/state.svelte.js');
const { currentDraft, addAttachments, addFiles, removeAtt, draft } = await load('codex/composer/atts.svelte.js');
const { draftKey, loadDraft, saveDraft } = await load('codex/composer/draft-storage.js');
const { quoteRef, quoteIntoThread, canQuoteRef } = await load('codex/chrome/sideDnd.svelte.js');
const { dropWsFiles } = await load('codex/page/drop.js');
const { submitDraft } = await load('codex/composer/submit.js');
const { me } = await load('state.svelte.js');
const { calls, result } = await load('codex/store.svelte.js');
const { db, storage, reads } = await load('store.js');
const { api } = await load('api.js');
const go = id => { threadOf(id); codex.sessionId = id; return currentDraft(); };
const submit = (delivery = 'step') => submitDraft({ delivery, launch() {}, steerFly() {} });
const file = name => new File(['data'], name);
const ref = { agent: 'claude', id: 'source' };
const later = (method) => {
  const d = Promise.withResolvers();
  api[method] = () => d.promise;
  return d;
};

test('同一拍切换线程、登录身份与恢复页面，附件只存可复原的字段', async () => {
  const a = go('a');
  a.text = 'first\nline';
  addAttachments([{ path: '/img.png', thumb: 'blob:never' }, { path: '/folder', kind: 'folder' }]);
  threadOf('b');
  codex.sessionId = 'b';
  addAttachments([{ path: '/other.txt' }]);
  assert.equal(currentDraft().text, '');
  assert.deepEqual(draft.atts.map(x => x.name), ['other.txt']);
  assert.equal(go('a').text, 'first\nline');
  assert.equal(draft.atts[0].thumb, '/img.png?token=secret');
  assert.equal(draft.atts[1].kind, 'folder');
  assert.doesNotMatch(db.get(a.key), /token|blob:|thumb|progress/);
  currentDraft().text = 'pagehide';
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(loadDraft(a.key).text, 'pagehide');
  me.uid = 'u2';
  assert.equal(currentDraft().text, '');
  assert.equal(draft.atts.length, 0);
  currentDraft().text = 'second';
  me.uid = 'u1';
  assert.equal(currentDraft().text, 'pagehide');
  assert.equal(draft.atts.length, 2);
  assert.notEqual(draftKey('x', 'y', 'z'), draftKey('x', 'y:z', ''));
});

test('切走即取消等待，回到原线程不再自动发送，后台上传或引用仍写回原身份', async () => {
  calls.length = 0;
  const a = go('upload');
  a.text = 'one';
  const f = later('uploadBlob'), w = later('fileToUpload'), q = later('post');
  addFiles([file('a.png')]);
  const ws = dropWsFiles(['dir/study.pdf']);
  const quote = quoteRef(ref);
  const wait = submit();
  assert.equal(a.pending, true);
  assert.equal(go('elsewhere').pending, false);
  await wait;
  assert.equal(go('upload').atts.length, 3);
  me.uid = 'u2';
  assert.equal(currentDraft().atts.length, 0);
  f.resolve({ path: '/a.png' });
  q.resolve({ path: '/quote.md', count: 7 });
  w.resolve({ path: '/study.pdf' });
  await Promise.all([ws, quote]);
  assert.equal(currentDraft().atts.length, 0);
  assert.equal(calls.length, 0);
  me.uid = 'u1';
  assert.deepEqual(currentDraft().atts.map(x => x.path), ['/a.png', '/study.pdf', '/quote.md']);
  await submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].attachments[2].quoteId, ref.id);
  assert.equal(calls[0].attachments[2].quoteAgent, 'claude');
  assert.equal(calls[0].attachments[2].count, 7);
  assert.equal(loadDraft(a.key), null);
});

test('只等当前草稿，移除、编辑或上传失败后不漏发，失败卡刷新后可移除', async () => {
  calls.length = 0;
  const d = go('failure');
  d.text = 'ask';
  const f = later('uploadBlob');
  addFiles([file('a.txt')]);
  const wait = submit();
  f.reject(new Error('offline'));
  assert.equal(await wait, '上传失败');
  assert.equal(d.atts[0].error, 'offline');
  go('b');
  const restored = go('failure');
  assert.ok(restored.atts[0].error);
  assert.equal(await submit(), '上传失败');
  removeAtt(restored.atts[0].id);
  const slow = later('uploadBlob');
  addFiles([file('slow.pdf')]);
  const cancel = submit();
  removeAtt(restored.atts[0].id);
  await cancel;
  slow.resolve({ path: '/gone' });
  const edit = later('uploadBlob');
  addFiles([file('edit.pdf')]);
  const cancelEdit = submit();
  restored.text = 'next';
  edit.resolve({ path: '/edit' });
  await cancelEdit;
  assert.deepEqual(restored.atts.map(a => a.path), ['/edit']);
  const q = later('post');
  const quote = quoteRef(ref);
  const failed = submit();
  q.reject(new Error('failed'));
  await quote;
  assert.equal(await failed, '上传失败');
  assert.equal(calls.length, 0);
});

test('上传完成后只发送一次，排队失败保留草稿，晚回执不覆盖后写的内容', async () => {
  calls.length = 0;
  const owner = go('queue');
  owner.text = 'original';
  current().running = true;
  current().turns.push({ id: 'turn' });
  const f = later('uploadBlob');
  addFiles([file('report.txt')]);
  result.queue = false;
  const first = submit('interrupt');
  await submit();
  f.resolve({ path: '/report' });
  assert.equal(await first, '排队失败');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].delivery, 'interrupt');
  assert.equal(owner.text, 'original');
  const receipt = Promise.withResolvers();
  result.queue = receipt.promise;
  const second = submit('queue');
  owner.text = 'new';
  addAttachments([{ path: '/other.txt' }]);
  go('other').text = 'different';
  receipt.resolve(true);
  await second;
  assert.equal(currentDraft().text, 'different');
  assert.equal(go('queue').text, 'new');
  assert.deepEqual(draft.atts.map(a => a.path), ['/other.txt']);
  assert.equal(calls.at(-1).delivery, 'queue');
  result.queue = true;
});

test('首页随项目选择保留；首轮编号在后台返回时，下一句和晚到的附件归新线程', async () => {
  const d = go('');
  d.text = 'hello';
  codex.projectId = 'project';
  assert.equal(currentDraft().text, 'hello');
  await submit();
  const th = current();
  codex._pendingNew = th;
  d.text = 'second';
  const f = later('uploadBlob');
  addFiles([file('first.md')]);
  go('away');
  th.id = 'created';
  codex.threads.created = th;
  codex.threads[NEW] = blankThread('');
  codex._pendingNew = null;
  assert.equal(go('').text, '');
  assert.equal(draft.atts.length, 0);
  f.resolve({ path: '/first.md' });
  await f.promise;
  assert.equal(go('created').text, 'second');
  assert.equal(draft.atts[0].path, '/first.md');
  assert.equal(go('').text, '');
});

test('首页换项目时撤销等待，前台正式编号沿用原草稿和上传', async () => {
  calls.length = 0;
  const d = go('');
  d.text = 'hello';
  const f = later('uploadBlob');
  addFiles([file('a.txt')]);
  const waiting = submit();
  codex.projectId = 'changed';
  assert.equal(currentDraft(), d);
  await waiting;
  f.resolve({ path: '/a.txt' });
  await f.promise;
  assert.equal(calls.length, 0);
  await submit();
  const th = current();
  codex._pendingNew = th;
  const oldKey = d.key;
  d.text = 'follow-up';
  const upload = later('uploadBlob');
  addFiles([file('b.txt')]);
  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(loadDraft(oldKey).atts[0].path, '');
  th.id = 'foreground';
  codex.threads.foreground = th;
  codex.threads[NEW] = blankThread('');
  codex.sessionId = th.id;
  codex._pendingNew = null;
  assert.equal(currentDraft(), d);
  assert.equal(loadDraft(oldKey), null);
  upload.resolve({ path: '/b.txt' });
  await upload.promise;
  assert.equal(loadDraft(d.key).text, 'follow-up');
  assert.equal(loadDraft(d.key).atts[0].path, '/b.txt');
});

test('首条挂起期间切身份，迟到的编号和上传不能搬走新身份的首页草稿', async () => {
  const d = go('');
  const th = current();
  codex._pendingNew = th;
  d.text = 'old owner';
  const upload = later('uploadBlob');
  addFiles([file('private.txt')]);
  me.uid = 'other-member';
  const other = currentDraft();
  assert.equal(other.text, '');
  other.text = 'stay here';
  addAttachments([{ path: '/other.txt' }]);
  th.id = 'assigned-late';
  codex.threads[th.id] = th;
  codex.threads[NEW] = blankThread('');
  codex._pendingNew = null;
  upload.resolve({ path: '/private.txt' });
  await upload.promise;
  assert.equal(currentDraft().text, 'stay here');
  assert.equal(go(th.id).text, '');
  assert.equal(draft.atts.length, 0);
  window.dispatchEvent(new Event('storage'));
  me.uid = 'u1';
  assert.equal(currentDraft().text, 'old owner');
  assert.deepEqual(draft.atts.map(a => a.path), ['/private.txt']);
  assert.equal(go('').text, '');
  me.uid = 'other-member';
  assert.equal(currentDraft().text, 'stay here');
  assert.deepEqual(draft.atts.map(a => a.path), ['/other.txt']);
  me.uid = 'u1';
});

test('侧栏拖入 B 时按 B 去重，历史和引用都晚于切到 C 也只写 B', async () => {
  go('has-quote');
  addAttachments([{ name: 'old.md', kind: 'chat', path: '/old.md', quoteAgent: ref.agent, quoteId: ref.id }]);
  assert.equal(canQuoteRef(ref, 'has-quote'), false);
  assert.equal(canQuoteRef(ref, 'target'), true);
  const history = Promise.withResolvers(), q = later('post');
  result.history = history.promise;
  const quoting = quoteIntoThread('target', ref);
  assert.equal(codex.sessionId, 'target');
  assert.equal(currentDraft().atts.length, 1);
  const third = go('third');
  assert.equal(canQuoteRef(ref, 'target'), false);
  assert.equal(canQuoteRef(ref, 'third'), true);
  history.resolve();
  q.resolve({ path: '/target.md', count: 3 });
  assert.equal(await quoting, true);
  assert.equal(third.atts.length, 0);
  assert.equal(canQuoteRef(ref, 'target'), false);
  assert.equal(go('target').atts[0].path, '/target.md');
});

test('超长文本全量落盘，切线程和悬停无需反复读盘；满额回执不能复活已发送内容', async () => {
  const large = '一二三📝'.repeat(60_000);
  const long = go('long');
  long.text = large;
  go('away');
  assert.equal(JSON.parse(db.get(long.key)).text, large);
  window.dispatchEvent(new Event('storage'));
  reads.length = 0;
  assert.equal(go('long').text, large);
  go('away');
  canQuoteRef(ref, 'long');
  canQuoteRef(ref, 'long');
  assert.equal(go('long').text, large);
  assert.equal(reads.filter(k => k === long.key).length, 1);
  const d = go('full');
  d.text = 'queued';
  d.flush();
  current().running = true;
  const receipt = Promise.withResolvers();
  result.queue = receipt.promise;
  const sending = submit();
  storage.limit = 0;
  try {
    d.text = large;
    go('other');
    receipt.resolve(true);
    await sending;
    assert.equal(db.has(d.key), false);
    assert.equal(go('full').text, large);
    go('other');
    assert.equal(go('full').text, large);
    window.dispatchEvent(new Event('storage'));
    assert.equal(loadDraft(d.key), null);
  } finally {
    storage.limit = Infinity;
    result.queue = true;
  }
});

test('同一线程的另一窗口已经落盘，延迟回执不能清除或覆盖新草稿', async () => {
  for (const next of ['', 'next']) {
    const d = go('two-windows-' + next);
    d.text = 'queued';
    d.flush();
    current().running = true;
    const receipt = Promise.withResolvers();
    result.queue = receipt.promise;
    const waiting = submit('queue');
    try {
      if (next) d.text = next;
      saveDraft(d.key, 'other window', [{ path: '/other.txt', name: 'other.txt' }]);
      const saved = db.get(d.key);
      // storage 通知可能还在事件队列里，不能只比较缓存。
      receipt.resolve(true);
      await waiting;
      assert.equal(db.get(d.key), saved);
      assert.equal(d.text, next);
      go('another-thread');
      const reopened = go('two-windows-' + next);
      assert.equal(reopened.text, 'other window');
      assert.equal(reopened.atts[0].path, '/other.txt');
      await submit();
      assert.equal(db.has(d.key), false, '重新打开的草稿本人可以正常发送');
    } finally { result.queue = true; }
  }
});

test('首轮编号到达时保留别的窗口写入的首页和目标线程草稿', async () => {
  const d = go('');
  d.text = 'first';
  await submit();
  const old = d.key, th = current();
  codex._pendingNew = th;
  th.id = 'late-window';
  const target = draftKey('test', d.account, th.id);
  saveDraft(old, 'new home', []);
  saveDraft(target, 'new thread', []);
  window.dispatchEvent(new Event('storage'));
  codex.threads[th.id] = th;
  codex.threads[NEW] = blankThread('');
  codex._pendingNew = null;
  go('away');
  assert.equal(go(th.id).text, 'new thread');
  assert.equal(go('').text, 'new home');
  currentDraft().text = '';
  currentDraft().flush();
});

test('首轮编号迁移时新键写入超额，刷新后仍可恢复旧键的下一句', async () => {
  const d = go('');
  d.text = 'first';
  await submit();
  const old = d.key, th = current();
  codex._pendingNew = th;
  d.text = 'follow-up';
  d.flush();
  storage.limit = 0;
  try {
    th.id = 'full-storage';
    codex.threads[th.id] = th;
    codex.threads[NEW] = blankThread('');
    codex._pendingNew = null;
    go('away');
    assert.equal(db.has(d.key), false);
    window.dispatchEvent(new Event('storage'));
    assert.equal(loadDraft(old)?.text, 'follow-up');
  } finally { storage.limit = Infinity; }
});

test('异常存储和过期草稿不会恢复，最多保留最近 60 份', () => {
  const key = draftKey('test', 'member', 'old');
  db.set(key, JSON.stringify({ at: 1, text: 'old' }));
  assert.equal(loadDraft(key), null);
  db.set('bridge-cx-draft:index', JSON.stringify([null, ['other', 0]]));
  db.set('other', 'safe');
  for (let i = 0; i < 61; i++) saveDraft(draftKey('test', 'member', i), 'saved', []);
  assert.equal(db.get('other'), 'safe');
  assert.equal(loadDraft(draftKey('test', 'member', 0)), null);
  assert.equal(loadDraft(draftKey('test', 'member', 1)).text, 'saved');
});

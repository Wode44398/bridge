import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './test-rig.mjs';

const { codex, threadOf } = await load('codex/store/state.svelte.js');
const { send, attach, stopAll } = await load('codex/store/run.svelte.js');
const { ui } = await load('state.svelte.js');
const { calls, codexHost, dock } = await load('dock.svelte.js');
const { onAgentFs, onAgentGoto, registerDraft, uiClientId } = await load('uiReport.js');
const { opened } = await load('preview.svelte.js');
const { api } = await load('api.js');
const sse = await load('sse.js');
const flush = () => new Promise(resolve => setImmediate(resolve));
const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
after(() => {
  stopAll();
  delete globalThis.document;
  delete globalThis.window;
  if (original) Object.defineProperty(globalThis, 'navigator', original);
  else delete globalThis.navigator;
});
function start(id, win = {}) {
  globalThis.document = { hidden: false, hasFocus: () => true };
  globalThis.window = win;
  calls.length = 0;
  ui.screen = 'chatgpt';
  codex.sessionId = id;
  codexHost.state.ws = '/project';
  assert.ok(send('test'));
  assert.equal(sse.sent.codexUiClient, uiClientId);
  assert.equal(sse.sent.client, win.AndroidStore ? 'apk' : 'web');
  return sse.stream.onEvent;
}

test('文件卡按工作空间定位，回放、过期和后台线程不抢工作台', () => {
  const emit = start('A');
  const preview = { type: 'wsx', op: 'preview', rel: './docs\\book.pdf', at: Date.now() };
  emit(preview);
  emit(preview);
  emit({ ...preview, rel: 'old.txt', at: Date.now() - 90_000 });
  emit({ ...preview, rel: '../wrong' });
  emit({ ...preview, rel: 'old.txt', replay: true });
  emit({ type: 'wsx', op: 'goto', ws: '/abc', rel: './nested/' });
  emit({ type: 'wsx', op: 'goto', rel: '' });
  emit({ type: 'term', id: 't' });
  emit({ type: 'term', id: 't' });
  emit({ type: 'browser', url: 'https://example.test/' });
  codex.sessionId = 'B';
  emit({ ...preview, rel: 'hidden.md' });
  emit({ type: 'browser' });
  emit({ type: 'term' });
  assert.deepEqual(calls, [
    ['files', { ws: '/project', rel: 'docs', open: 'book.pdf' }],
    ['files', { ws: '/abc', rel: 'nested', open: '' }],
    ['files', { ws: '/project', rel: '', open: '' }],
    ['term'], ['browser', 'https://example.test/'],
  ]);
  assert.equal(opened.length, 0);
  assert.equal(threadOf('A').turns.at(-1).rows.length, 0);
});

test('重连时只重建工具行，直播恢复后浏览器和终端仍能提示', () => {
  const emit = start('C');
  const tool = { kind: 'mcp', id: 'm1', server: 'bridge_browser', status: 'inProgress' };
  emit({ type: 'attach' });
  emit({ type: 'tool', tool, replay: true });
  emit({ type: 'browser', replay: true });
  emit({ type: 'term', replay: true });
  assert.equal(threadOf('C').turns.at(-1).rows[0].kind, 'mcp');
  assert.deepEqual(calls, []);
  emit({ type: 'tool', tool: { ...tool, id: 'm2' } });
  emit({ type: 'tool', tool: { ...tool, id: 'm2', status: 'completed' } });
  emit({ type: 'term' });
  emit({ type: 'tool', tool: { kind: 'bridge_tool', namespace: 'bridge_browser', id: 'b', args: { url: 'https://requested/' } } });
  emit({ type: 'browser', url: 'https://actual/' });
  assert.deepEqual(calls, [['browser', 'about:blank'], ['term'], ['browser', 'https://actual/']]);
});

test('发起窗口切到文件页也能响应草稿、截图、定位、预览，跟随窗口不抢答', async () => {
  const emit = start('D');
  const answers = [], nav = [], changes = [];
  api.uiAnswer = async (id, value) => answers.push([id, value]);
  api.get = async () => ({ rel: 'correct' });
  Object.assign(dock, { ws: '/other', meta: { rel: 'wrong' } });
  onAgentFs(rel => changes.push(rel));
  onAgentGoto(rel => nav.push(rel));
  registerDraft(() => ({ text: 'dirty' }));
  window.BridgeDesktop = { app: { capture: async () => 'data:image/png;base64,AA==' } };
  document.querySelector = () => null;
  ui.screen = 'files';
  const draft = { type: 'wsx', op: 'draft', id: 'd', client: uiClientId };
  emit({ ...draft, client: 'mirror' });
  emit({ ...draft, replay: true });
  assert.deepEqual(answers, []);
  emit(draft);
  emit(draft);
  emit({ ...draft, op: 'capture', id: 'c' });
  emit({ type: 'wsx', op: 'fs', rel: 'new.txt' });
  emit({ type: 'wsx', op: 'goto', rel: 'sub' });
  emit({ type: 'wsx', op: 'preview', rel: 'file.md' });
  await flush();
  emit({ type: 'wsx', op: 'goto', rel: 'loading' });
  emit({ type: 'wsx', op: 'preview', rel: 'loading.md' });
  codex.sessionId = 'unrelated';
  emit({ type: 'wsx', op: 'preview', rel: 'stale.md' });
  emit({ type: 'wsx', op: 'goto', rel: 'stale' });
  await flush();
  assert.equal(answers.length, 2);
  assert.deepEqual(answers[0], ['d', { text: 'dirty', client: uiClientId }]);
  assert.equal(answers[1][1].client, uiClientId);
  assert.equal(answers[1][1].image, 'data:image/png;base64,AA==');
  assert.deepEqual(nav, ['correct/sub']);
  assert.deepEqual(changes, ['new.txt']);
  assert.deepEqual(opened, [{ origin: 'cloud', ws: '/project', rel: 'file.md' }]);
  assert.deepEqual(calls, []);
});

test('只有发起手机执行，回放的未完成命令可认领，已执行或被其他窗口认领的不动文件', async () => {
  const emit = start('P', { AndroidStore: {} });
  const calls = [], writes = [], claimed = new Set(['taken']);
  api.post = async (url, body) => {
    assert.equal(url, '/api/phone-result');
    calls.push(body);
    if (body.claim && !claimed.has(body.cmdId)) {
      claimed.add(body.cmdId);
      return { remainingMs: 30000, command: { op: 'write', args: { path: 'local.txt', content: 'text' } } };
    }
    return {};
  };
  const frame = { type: 'phone_cmd', op: 'write', cmdId: 'pending', claim: true, deviceId: 'd:abc123' };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Android BridgeDevice/abc123' } });
  emit(frame);
  window.AndroidStore = { localList() {}, localWrite(...args) { writes.push(args); return '{"ok":true}'; } };
  emit({ ...frame, deviceId: 'd:other1' });
  assert.deepEqual(calls, []);
  await attach('remote');
  document.hidden = true;
  const following = sse.stream.onEvent;
  following({ type: 'attach' });
  following({ ...frame, replay: true });
  following({ ...frame, replay: true });
  following({ ...frame, cmdId: 'taken' });
  await flush();
  assert.deepEqual(writes, [['local.txt', 'text', false]]);
  assert.equal(calls.filter(b => b.ok).length, 1);
  assert.ok(calls.every(b => b.client === uiClientId));
  const old = { type: 'phone_cmd', cmdId: 'old', op: 'write', args: { path: 'old', content: 'test' } };
  following(old);
  emit(old);
  emit(old);
  emit({ type: 'attach' });
  emit({ ...old, cmdId: 'replayed' });
  assert.deepEqual(writes.slice(1), [['old', 'test', false]]);
});

test('认领回包晚于过期、轮结束或停止请求时，不能再写入手机', async () => {
  const writes = [];
  const win = { AndroidStore: { localList() {}, localWrite: (...args) => writes.push(args) } };
  const command = { op: 'write', args: { path: 'mock', content: 'mock' } };
  for (const reason of ['timeout', 'done', 'stopped', 'closed']) {
    let resolve;
    const emit = start('late-' + reason, win);
    api.post = () => new Promise(r => { resolve = r; });
    emit({ type: 'phone_cmd', cmdId: 'late', claim: true, deviceId: 'legacy' });
    assert.ok(resolve);
    if (reason === 'done') emit({ type: 'done' });
    if (reason === 'stopped') {
      const { stop } = await load('codex/store/run.svelte.js');
      const { codexApi } = await load('codex/api.js');
      let finish;
      codexApi.stop = () => new Promise(r => { finish = r; });
      const stopped = stop();
      resolve({ command, remainingMs: 30000 });
      await flush();
      finish();
      await stopped;
      continue;
    }
    if (reason === 'closed') stopAll();
    resolve({ command, remainingMs: reason === 'timeout' ? 0 : 30000 });
    await flush();
  }
  assert.deepEqual(writes, []);
});

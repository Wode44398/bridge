// 打开 / 重新打开一个正在跑的会话：服务端答复之前、答不上来时，对话区都不能显示成上一轮已经跑完。
// store、remote、history 用 svelte 编译器编出来真跑，网络、总线、通知换成桩。
import test, { after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const svelte = dirname(createRequire(join(here, '../../../package.json')).resolve('svelte/package.json'));
const href = (...p) => pathToFileURL(join(...p)).href;
const { compileModule } = await import(href(svelte, 'src/compiler/index.js'));
const dir = mkdtempSync(join(tmpdir(), 'agy-reopen-'));
after(() => rmSync(dir, { recursive: true, force: true }));
writeFileSync(join(dir, 'package.json'), '{"type":"module"}');

const w = globalThis.__agyReopen = {};
const noop = '() => {}', nil = 'async () => null';
const fns = (names, body = noop) => names.split(' ').map((n) => `export const ${n} = ${body};`).join('\n');
const STUBS = {
  '../sse.js': `const w = globalThis.__agyReopen;
    export const startChat = (p, h) => w.chat(p, h);
    export const resumeActive = (h, o) => w.resume(h, o);`,
  '../state.svelte.js': "export const caps = {}; export const ui = globalThis.__agyReopen.ui = { screen: 'agy' };",
  '../dock.svelte.js': fns('setAgyDockWs setAgyDockSession noteAgyAgentBrowser noteAgyAgentTerm openAgyDockFiles clearAgyAgentStack'),
  './subagents.svelte.js': 'export const agySubagents = {};' + fns('refreshAgySubagents resetAgySubagents'),
  './swarm.svelte.js': fns('refreshAgySwarm resetAgySwarm'),
  '../fsSync.svelte.js': fns('noteFsChange'),
  '../uiReport.js': fns('handleWsx'),
  '../widgetSeg.js': fns('narrowViewport'),
  '../notify.js': fns('agentStart agentStream agentEnd notifyKind'),
  '../phonecmd.js': fns('runPhoneCmd'),
  '../toast.svelte.js': 'export const showToast = (s) => globalThis.__agyReopen.toasts.push(s);',
  '../i18n.js': 'export const t = (s) => s; export const tr = (s) => s || "";',
  './api.js': 'export const AGY_PAGE_SIZE = 80; export const agyApi = globalThis.__agyReopen.api = {};',
  './settings.svelte.js': 'export const agyPrefs = { settings: {} };' + fns('registerAgyChatDefaultsHook') + fns('ensureAgySettingsLoaded', nil),
  './promptPresets.svelte.js': 'export const agyPresets = { draftPreset: () => null, resetPresetDraft() {}, adoptPresetDraft() {} };' + fns('registerAgyPresetChat'),
  '../api.js': 'export const api = { get: async () => ({}), post: async (...a) => globalThis.__agyReopen.post?.(...a) ?? {} };',
  '../bus.js': 'export const busOn = (fn) => { globalThis.__agyReopen.bus = fn; };',
  '../notices.svelte.js': fns('registerNoticeAgent noticeSessionSeen noticesLiveFor'),
  '../devices.svelte.js': fns('thisDeviceId'),
  '../preview.svelte.js': fns('agyArtifactUrl'),
  '../cache.js': fns('cacheAgySession') + 'export const getCachedAgySessionMeta = async () => globalThis.__agyReopen.cached;',
  './voice-peaks.js': fns('isVoiceAtt saveVoicePeaks'),
  '../collab/newborn.svelte.js': fns('newbornOf clearNewborn'),
  '../collabFamily.svelte.js': fns('watchFamily familyLinks'),
  '../collabRelayText.js': fns('relayTitle'),
  './workspace-actions.js': fns('selectProjectForNewChat selectDirectoryForNewChat createAgyProjectAt pinAgyProject renameAgyProject deleteAgyProject reorderAgyProjects locateAgyFileInWorkspace scrollToAgyCard uploadAgyFile pushAgyFolder attachAgyTransfer removeAgyDraftAtt pushAgyDraftAtt renameAgySession hideAgySession hideAgyWorkspaceSessions restoreAgySession restoreAllHiddenAgySessions'),
};
const at = {};
Object.entries(STUBS).forEach(([k, code], i) => { writeFileSync(join(dir, `stub${i}.js`), code); at[k] = href(dir, `stub${i}.js`); });
const REAL = ['store.svelte.js', 'remote.js', 'history.svelte.js'];
for (const n of REAL) at['./' + n] = href(dir, n);
for (const n of REAL) {
  writeFileSync(join(dir, n), compileModule(readFileSync(join(here, n), 'utf8'), { filename: n, generate: 'client' }).js.code
    .replace(/from\s+['"]svelte\/internal\/client['"]/g, `from '${href(svelte, 'src/internal/client/index.js')}'`)
    .replace(/from\s+['"](\.\.?\/[^'"]+)['"]/g, (_, p) => `from '${at[p] || href(here, p)}'`)
    .replace(/import\s+['"]svelte\/internal\/[\w/-]+['"];?/g, ''));
}
const store = await import(at['./store.svelte.js']);
const { agy } = store;

const OLD = [{ role: 'user', text: '介绍一下' }, { role: 'assistant', text: '旧回答', status: 'completed' }];
const NEW = '把原语音拉下来';
const run = { sessionId: 's1', userText: NEW, startedAt: 1000 };
const history = (messages, extra) => ({ messages, start: 0, total: messages.length, headKey: 'k', fp: 'f1', ...extra });
const active = { active: true, ...run, queue: [], activeSessions: [run] };
const gate = () => { const g = {}; g.promise = new Promise((yes, no) => { g.yes = yes; g.no = no; }); return g; };
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const texts = () => agy.messages.map((m) => (m.role === 'user' ? m.text : m.md || m.status));
const attach = (extra) => w.stream.onEvent({ type: 'attach', sessionId: 's1', userText: NEW, turn: 1000, elapsedMs: 5, ...extra });

await store.bootAgy();
beforeEach(async () => {
  mock.timers.reset();
  store.newAgyChat();
  Object.assign(w, { toasts: [], post: null, stream: null, attached: 0, cached: { v: history(OLD), fp: 'f1' }, resume: async (h) => { w.attached++; w.stream = h; return { stop() { w.stopped = (w.stopped || 0) + 1; } }; }, stopped: 0 });
  Object.assign(w.api, { active: async () => active, getSession: async () => history(OLD, { live: true }), listSessions: async () => ({ sessions: [] }), quota: async () => null });
  agy.activeSessionIds = [];
  w.bus({ type: 'agy.run', live: false, sessionId: 's1' });
});
const known = () => w.bus({ type: 'agy.run', live: true, turn: 1000, ...run, sessionId: 's1' });

test('服务端还没答复：缓存后面接着在跑的这一轮，状态是在跑', async () => {
  known();
  const g = gate();
  w.api.active = () => g.promise;
  store.openAgySession('s1');
  await settle();
  assert.deepEqual(texts(), ['介绍一下', '旧回答', NEW, 'streaming']);
  assert.equal(agy.busy, true);
  g.yes(active);
  await settle();
  attach({ userAtts: [{ path: 'C:/a.png', name: 'a.png', kind: 'image' }] });
  assert.deepEqual(texts(), ['介绍一下', '旧回答', NEW, 'streaming']);
  assert.equal(agy.messages[2].atts.length, 1);
  assert.equal(w.attached, 1);
});

test('点正直播着的这一行：直播不拆，已经看到的内容还在', async () => {
  known();
  await store.openAgySession('s1');
  attach();
  w.stream.onEvent({ type: 'text', text: '正在下载' });
  await store.openAgySession('s1');
  assert.equal(texts().at(-1), '正在下载');
  assert.deepEqual([w.stopped, w.attached, agy.busy], [0, 1, true]);
});

test('直播断了重新打开：等答复时与历史落地后，已经看到的步骤一直在', async () => {
  known();
  await store.openAgySession('s1');
  attach();
  w.stream.onEvent({ type: 'text', text: '正在下载' });
  const g = gate();
  w.api.getSession = () => g.promise;
  w.stream.onEnded('s1');
  await settle();
  assert.deepEqual([texts().at(-1), agy.busy], ['正在下载', true]);
  g.yes(history(OLD, { live: true }));
  await settle();
  assert.deepEqual(texts(), ['介绍一下', '旧回答', NEW, '正在下载']);
  assert.equal(w.attached, 2);
});

test('答不上来：保持在跑，一直再问，连上后接回', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  known();
  const fail = async () => { throw new Error('Failed to fetch'); };
  Object.assign(w.api, { active: fail, getSession: fail });
  store.openAgySession('s1');
  await settle();
  for (const ms of [1500, 4000, 10_000, 30_000, 30_000]) {
    assert.deepEqual([texts().at(-2), agy.busy, agy.reconnecting], [NEW, true, true]);
    mock.timers.tick(ms);
    await settle();
  }
  Object.assign(w.api, { active: async () => active, getSession: async () => history(OLD, { live: true }) });
  mock.timers.tick(30_000);
  await settle();
  assert.deepEqual([w.attached, agy.busy, agy.reconnecting], [1, true, false]);
});

test('其实已经跑完：占位撤掉，落完整历史，侧栏的运行点一起灭', async () => {
  known();
  w.api.active = async () => ({ active: false });
  w.api.getSession = async () => history([...OLD, { role: 'user', text: NEW }, { role: 'assistant', text: '好了', status: 'completed' }]);
  await store.openAgySession('s1');
  assert.deepEqual(texts(), ['介绍一下', '旧回答', NEW, '好了']);
  assert.deepEqual([agy.busy, agy.activeSessionIds.length, w.attached], [false, 0, 0]);
  known();
  store.newAgyChat();
  w.api.getSession = async () => ({ unchanged: true });
  await store.openAgySession('s1');
  assert.deepEqual([texts(), agy.busy], [['介绍一下', '旧回答'], false]);
});

test('开跑的广播漏了：总线重连带来的在跑清单里有它，就接上', async () => {
  w.api.active = async () => ({ active: false });
  w.api.getSession = async () => history(OLD);
  await store.openAgySession('s1');
  assert.equal(agy.busy, false);
  w.api.active = async () => active;
  w.api.getSession = async () => history(OLD, { live: true });
  w.bus({ type: 'hello', ext: [{ agent: 'agy', runs: [run] }] });
  await settle();
  assert.deepEqual([w.attached, agy.busy, texts().at(-2)], [1, true, NEW]);
});

test('取历史之后才开跑：两个答复对不上时再问一次，不漏掉这一轮', async () => {
  let n = 0;
  w.api.getSession = async () => (n++ ? history(OLD, { live: true }) : history(OLD));
  await store.openAgySession('s1');
  assert.deepEqual([n, w.attached, agy.busy], [2, 1, true]);
});

test('服务端明确说没有这个会话：不反复去问', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let n = 0;
  w.api.active = async () => ({ active: false });
  w.api.getSession = async () => { n++; throw Object.assign(new Error('x'), { status: 404 }); };
  await store.openAgySession('s1');
  mock.timers.tick(60_000);
  await settle();
  assert.deepEqual([n, agy.busy], [1, false]);
});

const down = async () => { throw new Error('Failed to fetch'); };
const ids = () => agy.messages.map((m) => m.id);
const unique = () => assert.equal(new Set(ids()).size, ids().length, ids().join());
const postVia = (fn) => { w.post = fn; };

test('重试期间发的话：发送失败时草稿放回来，不因为自动重开而丢掉', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  known();
  Object.assign(w.api, { active: down, getSession: down });
  store.openAgySession('s1');
  await settle();
  const g = gate();
  postVia(() => g.promise);
  agy.draftText = '补一句';
  store.sendAgyMessage();
  assert.equal(agy.draftText, '');
  mock.timers.tick(1500);
  await settle();
  g.no(new Error('Failed to fetch'));
  await settle();
  assert.equal(agy.draftText, '补一句');
  agy.draftText = '';
});

test('列表带回来的在跑快照比收尾更早：不把跑完的一轮又接一遍', async () => {
  known();
  await store.openAgySession('s1');
  attach();
  const g = gate();
  w.api.listSessions = () => g.promise;
  const refreshing = store.refreshAgySessions();
  w.stream.onEvent({ type: 'text', text: '好了' });
  w.api.active = async () => ({ active: false, activeSessions: [] });
  w.stream.onEvent({ type: 'done' });
  g.yes({ sessions: [] });
  await refreshing;
  await settle();
  assert.deepEqual([texts(), agy.busy, agy.activeSessionIds.length], [['介绍一下', '旧回答', NEW, '好了'], false, 0]);
});

test('重连超时后重开：接着用屏幕上那一轮，id 不重复', async () => {
  known();
  await store.openAgySession('s1');
  attach();
  w.stream.onEvent({ type: 'text', text: '正在下载' });
  const g = gate();
  w.api.getSession = () => g.promise;
  w.stream.onError(new Error('连接超时'));
  w.stream.onEnded('s1');
  await settle();
  assert.deepEqual([texts().at(-1), agy.messages.at(-1).status, agy.busy], ['正在下载', 'streaming', true]);
  unique();
  g.yes(history(OLD, { live: true }));
  await settle();
  attach();
  unique();
  assert.equal(agy.messages.length, 4);
});

test('服务端说不在跑、历史却取不到：不再按在跑显示，试几次就停', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  known();
  let n = 0;
  w.api.active = async () => ({ active: false });
  w.api.getSession = async () => { n++; throw Object.assign(new Error('x'), { status: 500 }); };
  store.openAgySession('s1');
  await settle();
  assert.equal(agy.busy, false);
  for (let i = 0; i < 20; i++) { mock.timers.tick(30_000); await settle(); }
  assert.deepEqual([n, agy.busy, agy.reconnecting, texts()], [5, false, false, ['介绍一下', '旧回答']]);
});

test('占位期间发的话被服务端直接开跑：接上新的一轮', async () => {
  known();
  const g = gate();
  w.api.active = () => g.promise;
  store.openAgySession('s1');
  await settle();
  w.api.active = async () => ({ ...active, userText: '再来一条', activeSessions: [{ ...run, userText: '再来一条' }] });
  postVia(async () => ({ started: true }));
  await store.sendAgyMessage('再来一条', []);
  g.yes({ active: false });
  await settle();
  assert.deepEqual([texts(), agy.busy, w.attached, agy.activeSessionIds], [['介绍一下', '旧回答', '再来一条', 'streaming'], true, 1, ['s1']]);
});

test('等答复时才开跑：不按旧答复当成不在跑', async () => {
  const g = gate();
  w.api.active = () => g.promise;
  store.openAgySession('s1');
  await settle();
  known();
  w.api.active = async () => active;
  g.yes({ active: false });
  await settle();
  assert.deepEqual([w.attached, agy.busy, texts().at(-2)], [1, true, NEW]);
});

test('历史没取到、只挂上了直播：再点一次重新载入', async () => {
  let n = 0;
  w.cached = null;
  w.api.getSession = async () => { if (!n++) throw Object.assign(new Error('x'), { status: 500 }); return history(OLD, { live: true }); };
  await store.openAgySession('s1');
  assert.deepEqual([w.attached, w.toasts.length], [1, 1]);
  await store.openAgySession('s1');
  assert.deepEqual([n, texts()], [2, ['介绍一下', '旧回答', NEW, 'streaming']]);
});

test('没有本机缓存：等答复时也显示在跑的这一轮，断网照样重试', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  w.cached = null;
  known();
  Object.assign(w.api, { active: down, getSession: down });
  store.openAgySession('s1');
  await settle();
  assert.deepEqual([texts(), agy.busy, agy.loadingSession, w.toasts.length], [[NEW, 'streaming'], true, false, 0]);
  Object.assign(w.api, { active: async () => active, getSession: async () => history(OLD, { live: true }) });
  mock.timers.tick(1500);
  await settle();
  assert.deepEqual([w.attached, texts().length], [1, 4]);
});

test('两个答复一直对不上、或直播一直挂不上：保持在跑并接着问，不熄运行点', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  known();
  w.api.getSession = async () => history(OLD);
  await store.openAgySession('s1');
  assert.deepEqual([agy.busy, agy.activeSessionIds, texts().at(-2)], [true, ['s1'], NEW]);
  w.api.getSession = async () => history(OLD, { live: true });
  const ok = w.resume;
  w.resume = async () => null;
  mock.timers.tick(1500);
  await settle();
  assert.deepEqual([agy.busy, agy.activeSessionIds], [true, ['s1']]);
  w.resume = ok;
  mock.timers.tick(30_000);
  await settle();
  assert.equal(w.attached, 1);
  unique();
});

test('自动重试不关侧栏、不清排队；页面不可见时不重试，回来接着', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  known();
  Object.assign(w.api, { active: down, getSession: down });
  store.openAgySession('s1');
  await settle();
  agy.drawerOpen = true;
  agy.queue = [{ id: 'q' }];
  mock.timers.tick(1500);
  await settle();
  assert.deepEqual([agy.drawerOpen, agy.queue.length], [true, 1]);
  Object.assign(w.api, { active: async () => active, getSession: async () => history(OLD, { live: true }) });
  w.ui.screen = 'claude';
  mock.timers.tick(60_000);
  await settle();
  assert.equal(w.attached, 0);
  w.ui.screen = 'agy';
  store.checkAgyForegroundSync();
  await settle();
  assert.deepEqual([w.attached, agy.busy], [1, true]);
  agy.drawerOpen = false;
});

test('重开途中来了后台唤醒：只挂一条直播', async () => {
  const g = gate();
  w.api.active = () => g.promise;
  store.openAgySession('s1');
  await settle();
  w.bus({ type: 'agy.run', live: true, turn: 1000, backgroundWake: true, ...run });
  await settle();
  assert.equal(w.attached, 0);
  g.yes(active);
  await settle();
  assert.equal(w.attached, 1);
});

test('切走之后旧会话的打开还没回来：当前会话开跑照样接上', async () => {
  const g = gate();
  w.api.active = (id) => (id === 's0' ? g.promise : Promise.resolve({ active: false }));
  w.api.getSession = async () => history(OLD);
  store.openAgySession('s0');
  await settle();
  await store.openAgySession('s1');
  assert.equal(agy.busy, false);
  w.api.active = async () => active;
  w.api.getSession = async () => history(OLD, { live: true });
  w.bus({ type: 'agy.run', live: true, turn: 2000, ...run, startedAt: 2000 });
  await settle();
  assert.deepEqual([w.attached, agy.busy], [1, true]);
  g.yes({ active: false });
  await settle();
  assert.deepEqual([agy.sessionId, w.attached, agy.busy], ['s1', 1, true]);
});

test('不在跑但历史没取到时发新话：旧的占位不夹在中间', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  known();
  w.api.active = async () => ({ active: false });
  w.api.getSession = async () => { throw Object.assign(new Error('x'), { status: 500 }); };
  await store.openAgySession('s1');
  assert.deepEqual(texts(), ['介绍一下', '旧回答']);
  w.chat = () => ({ stop() {} });
  store.sendAgyMessage('新的话', []);
  assert.deepEqual(texts(), ['介绍一下', '旧回答', '新的话', 'streaming']);
});

test('很长的提问断线重开：总线给的是截断的，也认得出是同一轮', async () => {
  const long = '很长的话'.repeat(80);
  w.bus({ type: 'agy.run', live: true, turn: 1000, ...run, userText: long.slice(0, 200) + '…' });
  await store.openAgySession('s1');
  attach({ userText: long });
  Object.assign(w.api, { active: () => new Promise(() => {}), getSession: () => new Promise(() => {}) });
  mock.timers.enable({ apis: ['setTimeout'] });
  w.stream.onError(new Error('连接超时'));
  w.stream.onEnded('s1');
  await settle();
  assert.equal(agy.messages.filter((m) => m.role === 'user').length, 2);
  assert.equal(agy.messages.at(-1).status, 'streaming');
});

test('没有缓存、会话已删除：照样提示', async () => {
  w.cached = null;
  known();
  w.api.active = async () => ({ active: false });
  w.api.getSession = async () => { throw Object.assign(new Error('x'), { status: 404, body: { error: '该对话已删除' } }); };
  await store.openAgySession('s1');
  assert.deepEqual([w.toasts, agy.busy, agy.messages.length], [['该对话已删除'], false, 0]);
});

test('在跑状态没问到、期间刚开跑：重新问，不熄运行点', async () => {
  const g = gate();
  w.api.active = () => g.promise;
  w.api.getSession = async () => history(OLD);
  store.openAgySession('s1');
  await settle();
  known();
  w.api.active = async () => active;
  w.api.getSession = async () => history(OLD, { live: true });
  g.no(new Error('Failed to fetch'));
  await settle();
  assert.deepEqual([w.attached, agy.busy, agy.activeSessionIds], [1, true, ['s1']]);
});

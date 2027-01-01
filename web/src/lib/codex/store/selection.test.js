// 编译实际 store，控制历史、实时事件的到达顺序，并检查发给 startChat 的参数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from './test-rig.mjs';

const { codex, threadOf } = await load('codex/store/state.svelte.js');
const { openThread, newThread } = await load('codex/store/sessions.svelte.js');
const { selectModel, settleSelection, powerOf, findModel, speedOf, poolDestination, loadModels } = await load('codex/store/catalog.svelte.js');
const { codexPrefs } = await load('codex/prefs.svelte.js');
const { send, resumeAll, watchBus } = await load('codex/store/run.svelte.js');
const { codexApi } = await load('codex/api.js');
const sse = await load('sse.js');
const bus = await load('bus.js');
watchBus();
const model = 'gpt-6.3-astra';
const selection = (effort) => ({ model, effort, serviceTier: effort === 'persistent' ? 'fast' : null });
const history = (effort) => ({ last: selection(effort) });
const models = { merged: [{ id: model, serviceTiers: [{ id: 'priority' }],
  supportedReasoningEfforts: ['high', 'persistent'].map(effort => ({ effort })) }] };
codex.models = models;

test('High 历史迟到只填自己的缓存，当前会话保持 Persistent，发送也一致', async () => {
  const slow = Promise.withResolvers();
  codexApi.session = id => id === 'A' ? slow.promise : history('persistent');
  const a = openThread('A');
  await openThread('B');
  slow.resolve(history('high'));
  await a;
  assert.equal(threadOf('A').last.effort, 'high');
  assert.equal(codex.effort, 'persistent');
  assert.equal(send('测试'), true);
  assert.equal(sse.sent.codexEffort, 'persistent');
  assert.equal(sse.sent.codexServiceTier, 'fast');
  await openThread('A');
  assert.equal(codex.effort, 'high');
});

test('同一会话两次加载乱序，旧结果不能回滚新结果', async () => {
  const slow = Promise.withResolvers();
  codexApi.session = () => slow.promise;
  const old = openThread('C');
  codexApi.session = () => history('persistent');
  await openThread('C');
  slow.resolve(history('high'));
  await old;
  assert.equal(threadOf('C').last.effort, 'persistent');
  assert.equal(codex.effort, 'persistent');
});

test('加载中手动调档，切走再回来和刷新目录都保留，发送后续改不被本轮回执覆盖', async () => {
  codexApi.session = () => history('high');
  const loading = openThread('D');
  selectModel({ effort: 'persistent' });
  await loading;
  newThread();
  selectModel({ effort: 'high' });
  await openThread('D');
  settleSelection();
  assert.equal(codex.effort, 'persistent');
  assert.equal(send('测试'), true);
  assert.equal(sse.sent.codexEffort, 'persistent');
  selectModel({ effort: 'high' });
  sse.stream.onEvent({ type: 'session', sessionId: 'D', ...selection('persistent') });
  assert.equal(codex.effort, 'high');
  assert.equal(threadOf('D').last.effort, 'persistent');
});

test('接回在跑的轮，历史晚到和重放都不覆盖较新的配置', async () => {
  codexApi.active = async () => ({ runs: [{ sessionId: 'E' }] });
  await resumeAll();
  sse.stream.onEvent({ type: 'session', sessionId: 'E', ...selection('persistent') });
  codexApi.session = () => history('high');
  await openThread('E');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(threadOf('E').loaded, true);
  assert.equal(codex.effort, 'persistent');
  bus.emit({ type: 'codex.config', sessionId: 'E', effort: 'high' });
  sse.stream.onEvent({ type: 'session', sessionId: 'E', ...selection('persistent') });
  assert.equal(codex.effort, 'high');
  assert.equal(threadOf('E').last.effort, 'high');
});

test('加载前直接发送由服务端沿用原会话，晚到的会话事件不改新对话', async () => {
  codexApi.session = () => history('persistent');
  const loading = openThread('F');
  assert.equal(send('测试'), true);
  for (const k of ['codexModel', 'codexEffort', 'codexUltra', 'codexServiceTier']) assert.equal(sse.sent[k], undefined);
  await loading;
  newThread();
  selectModel({ effort: 'high' });
  sse.stream.onEvent({ type: 'session', sessionId: 'F', ...selection('persistent') });
  assert.equal(codex.effort, 'high');
  assert.equal(threadOf('F').last.effort, 'persistent');
});

test('型号目录晚于历史时恢复该会话的设置', async () => {
  codex.models = { merged: [] };
  codexApi.session = () => history('persistent');
  await openThread('G');
  codex.models = models;
  settleSelection();
  assert.equal(codex.effort, 'persistent');
});

test('慢请求期间切到新对话，旧历史不修改新对话的选项', async () => {
  codexApi.session = () => history('high');
  const loading = openThread('H');
  newThread();
  selectModel({ model, effort: 'persistent', speed: 'fast' });
  await loading;
  assert.equal(codex.effort, 'persistent');
  assert.equal(codex.speed, 'fast');
});

test('本轮回执只消耗发送时的选择，之后可以正常接收远端档位', async () => {
  codexApi.session = () => history('high');
  await openThread('I');
  selectModel({ effort: 'persistent' });
  assert.equal(send('测试'), true);
  sse.stream.onEvent({ type: 'session', sessionId: 'I', ...selection('persistent') });
  assert.equal(threadOf('I').pendingSelection, null);
  bus.emit({ type: 'codex.config', sessionId: 'I', effort: 'high' });
  assert.equal(codex.effort, 'high');
});

const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const full = { ...models.merged[0], ultraBase: 'xhigh', supportedReasoningEfforts: levels.map(effort => ({ effort })) };
test('开关可逆，老会话按账号基础档拆开，不覆盖原生选项', async () => {
  codex.models = { merged: [full] };
  codexApi.session = () => history('ultra');
  await openThread('native');
  assert.equal(powerOf().effort, 'ultra');
  codexPrefs.splitUltra = true;
  assert.deepEqual(powerOf(), { split: true, checked: true, effort: 'xhigh', efforts: levels.filter(e => e !== 'ultra') });
  codex.models = { merged: [{ ...full, ultraBase: 'max' }] };
  assert.equal(powerOf().effort, 'max');
  codexPrefs.splitUltra = false;
  assert.equal(powerOf().effort, 'ultra');
  assert.equal(powerOf().split, false);
  assert.equal(send('测试'), true);
  assert.equal(sse.sent.codexEffort, 'ultra');
  assert.equal(sse.sent.codexUltra, false);
});

test('拆分后所有基础档、速度、持续执行可组合，未确认选择不被重放覆盖', async () => {
  codexPrefs.splitUltra = true;
  codex.models = { merged: [full, { ...models.merged[0], id: 'other' }] };
  codexApi.session = () => ({ last: { ...selection('persistent'), ultra: true } });
  await openThread('split');
  assert.equal(powerOf().checked, true);
  selectModel({ ultra: false });
  assert.equal(powerOf().effort, 'persistent');
  selectModel({ ultra: true });
  for (const effort of levels.filter(e => e !== 'ultra')) {
    selectModel({ effort });
    settleSelection();
    assert.equal(powerOf().effort, effort);
    assert.equal(powerOf().checked, true);
  }
  assert.equal(send('测试'), true);
  assert.deepEqual([sse.sent.codexEffort, sse.sent.codexUltra, sse.sent.codexServiceTier], ['persistent', true, 'fast']);
  selectModel({ ultra: false });
  sse.stream.onEvent({ type: 'session', sessionId: 'split', ...selection('persistent'), ultra: true });
  assert.equal(powerOf().checked, false);
  selectModel({ ultra: true, effort: 'max' });
  codexPrefs.splitUltra = false;
  assert.equal(powerOf().checked, false);
  assert.equal(powerOf().effort, 'max');
  codexPrefs.splitUltra = true;
  selectModel({ model: 'other' });
  assert.equal(powerOf().split, false);
  assert.equal(powerOf().checked, false);
  selectModel({ model });
  assert.equal(powerOf().checked, false);
});

test('通用新线程不沿用上次项目，首轮认领时工作目录随会话保存', () => {
  newThread({ projectId: 'p1' });
  assert.equal(codex.projectId, 'p1');
  newThread();
  assert.equal(codex.projectId, '');
  assert.equal(send('项目外对话'), true);
  assert.equal(sse.sent.codexProjectId, 'projectless');
  sse.stream.onEvent({ type:'session', sessionId:'outside', workspacePath:'/chat/a' });
  assert.equal(threadOf('outside').workspacePath, '/chat/a');
  assert.equal(codex.sessions.find(s => s.id === 'outside').projectId, 'projectless');
});

// 收尾由画面帧推进，node 里没有
const withFrames = (t) => { globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 0); t.after(() => { delete globalThis.requestAnimationFrame; }); };

test('老会话里亲手选了另一边的模型：先把会话迁过去再发；只拨强度、同一边的不迁', async (t) => {
  withFrames(t);
  codex.models = { ...models, hub: [{ service: 'svc', name: 'S', models: [{ id: 'svc/m1', name: 'M1', efforts: ['high'] }] }] };
  codex.pool = { activeId: 'cx-a', accounts: [{ id: 'cx-a' }] };
  const ops = [], tick = () => new Promise((r) => setImmediate(r));
  codexApi.op = async (op, sid, body) => { ops.push([op, sid, body.toAccount]); return { ok: true }; };
  codexApi.session = () => ({ ...history('high'), accountId: 'cx-old' });

  await openThread('X1');
  selectModel({ effort: 'persistent' });
  send('同一边');
  assert.equal(sse.sent.sessionId, 'X1');
  assert.deepEqual(ops, []);

  await openThread('X1b');
  selectModel({ model });
  send('亲手选了同一边的');
  assert.equal(sse.sent.sessionId, 'X1b');
  assert.deepEqual(ops, []);

  // 原来的型号从目录里没了，显示的是兜底：只拨强度不迁
  codexApi.session = () => ({ last: { model: 'svc/gone', effort: 'high' }, accountId: 'hub' });
  await openThread('X1c');
  selectModel({ effort: 'persistent' });
  assert.equal(codex.model, model);
  send('只拨了强度');
  assert.equal(sse.sent.sessionId, 'X1c');
  assert.deepEqual(ops, []);

  codexApi.session = () => ({ ...history('high'), accountId: 'cx-old' });
  await openThread('X2');
  selectModel({ model: 'svc/m1' });
  assert.equal(codex.model, 'svc/m1');
  assert.equal(send('换到模型中心'), true);
  assert.notEqual(sse.sent.sessionId, 'X2', '迁完才发');
  await tick();
  assert.deepEqual(ops, [['migrate', 'X2', 'hub']]);
  assert.deepEqual([sse.sent.sessionId, sse.sent.codexModel], ['X2', 'svc/m1']);
  assert.equal(threadOf('X2').accountId, 'hub');
  assert.ok(threadOf('X2').turns.at(-1).rows.some((r) => r.code === 'switch' && r.data.to === 'hub'));
  sse.stream.onEvent({ type: 'session', sessionId: 'X2', model: 'svc/m1', effort: 'high', accountId: 'hub' });

  // 换回 ChatGPT 账号的模型：迁到当前账号
  codexApi.session = () => ({ last: { model: 'svc/m1', effort: 'high' }, accountId: 'hub' });
  await openThread('X3');
  selectModel({ model });
  send('换回来');
  await tick();
  assert.deepEqual(ops.at(-1), ['migrate', 'X3', 'cx-a']);
  assert.equal(sse.sent.sessionId, 'X3');

  // 迁不过去：不发，原因落在这一轮上
  codexApi.op = async () => { throw Object.assign(new Error('x'), { status: 409, body: { error: '这个会话正在迁移' } }); };
  codexApi.session = () => ({ ...history('high'), accountId: 'cx-old' });
  await openThread('X4');
  selectModel({ model: 'svc/m1' });
  send('迁不动');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sse.sent.sessionId, 'X3');
  const turn = threadOf('X4').turns.at(-1);
  assert.deepEqual([turn.status, turn.error.message], ['error', '这个会话正在迁移']);
});

test('开跑前被拒的：会话钉着哪个账号跟着错误进到这一轮，界面据此给「切换账号继续」', async (t) => {
  withFrames(t);
  codexApi.session = () => history('high');
  await openThread('Y');
  send('继续');
  const limit = { accountId: 'cx-b', until: null, switched: false, kind: 'account' };
  sse.stream.onError(Object.assign(new Error('Codex 账号「b」已停用'), { status: 409, limit }));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(threadOf('Y').turns.at(-1).error?.limit, limit);
});

test('这台设备记着的账号是旧的：服务端说模型不在这一边，更正后迁过去重发一次；没亲手选的只报原因', async (t) => {
  withFrames(t);
  codex.models = { ...models, hub: [{ service: 'svc', name: 'S', models: [{ id: 'svc/m1', name: 'M1', efforts: ['high'] }] }] };
  const pool = { activeId: 'cx-a', accounts: [{ id: 'cx-a' }] };
  codex.pool = null;
  codexApi.pool = async () => pool;
  const ops = [], wait = () => new Promise((r) => setTimeout(r, 50));
  codexApi.op = async (op, sid, body) => { ops.push([op, sid, body.toAccount]); return { ok: true }; };
  codexApi.session = () => ({ ...history('high'), accountId: 'cx-old' });
  const side = () => Object.assign(new Error('其中没有'), { status: 409, code: 'model-side', accountId: 'hub' });
  // 同 sse.js：409 先 onError，紧接着 onClose
  const refuse = () => { const s = sse.stream; s.onError(side()); s.onClose(); };

  await openThread('S1');
  selectModel({ model });
  send('继续');
  assert.deepEqual(ops, []);
  const first = sse.sent;
  refuse();
  await wait();
  assert.deepEqual(ops, [['migrate', 'S1', 'cx-a']]);
  assert.notEqual(sse.sent, first, '迁完重发');
  assert.deepEqual([sse.sent.sessionId, sse.sent.codexModel, threadOf('S1').accountId], ['S1', model, 'cx-a']);
  // 重发还是被拒：报出来，不来回试
  refuse();
  await wait();
  assert.equal(ops.length, 1);
  assert.equal(threadOf('S1').turns.at(-1).status, 'error');

  await openThread('S2');
  selectModel({ effort: 'persistent' });
  send('继续');
  refuse();
  await wait();
  assert.equal(ops.length, 1);
  assert.equal(threadOf('S2').turns.at(-1).error.message, '其中没有');
});

test('Sol 的速度按账号目录显示与发送，手动切号、智能分配和续聊使用各自的档位', async () => {
  const id = 'gpt-6.2-sol';
  const fast = { ...models.merged[0], id }, both = { ...fast, serviceTiers: [{ id: 'ultrafast' }, { id: 'priority' }] };
  const pool = { activeId: 'pro', accounts: [{ id: 'plus' }, { id: 'pro' }], pickedAt: 10 };
  codex.models = { merged: [fast], accounts: { plus: [fast], pro: [both] } };
  codex.pool = pool;
  newThread();
  selectModel({ model: id, speed: 'ultrafast' });
  assert.deepEqual(findModel(id).speeds, ['fast', 'ultrafast']);
  assert.equal(speedOf(), 'ultrafast');
  codex.pool = { ...pool, activeId: 'plus' };
  assert.deepEqual(findModel(id).speeds, ['fast']);
  assert.equal(speedOf(), 'fast');
  codex.pool = { ...pool, activeId: 'plus', router: { enabled: true, strategy: 'smart' }, speedAccounts: ['plus', 'pro'] };
  assert.equal(speedOf(), 'ultrafast', '智能分派按可用账号合并速度，当前号不是 Pro 也能选择');
  assert.equal(poolDestination(id, 'ultrafast'), 'pro');
  assert.equal(poolDestination(id, 'fast'), 'plus');
  codex.pool.speedAccounts = ['plus'];
  assert.equal(speedOf(), 'fast', '唯一支持该档的账号已冷却');
  codex.pool.speedAccounts = ['plus', 'pro'];
  codexApi.session = () => ({ accountId: 'plus', last: { model: id, effort: 'high', serviceTier: 'fast' } });
  await openThread('sol-plus');
  selectModel({ speed: 'ultrafast' });
  assert.equal(send('选定速度'), true);
  assert.equal(sse.sent.codexServiceTier, 'ultrafast', '已有 Plus 会话也能选档后换号');
  codexApi.session = () => ({ accountId: 'pro', accountSince: 20, last: { model: id, effort: 'high', serviceTier: 'ultrafast' } });
  await openThread('sol-pro');
  assert.equal(speedOf(), 'ultrafast', '已有会话沿用自己的账号');
  codex.pool = { ...pool, activeId: 'plus' };
  assert.equal(speedOf(), 'ultrafast', '上次手动切号早于会话落到这个账号的时间');
  codex.pool.pickedAt = 30;
  assert.equal(speedOf(), 'fast');
  assert.equal(send('继续'), true);
  assert.equal(sse.sent.codexServiceTier, 'fast');
  codex.pool = pool;
  await openThread('sol-again');
  assert.equal(send('继续'), true);
  assert.equal(sse.sent.codexServiceTier, 'ultrafast');
  const session = { type: 'session', sessionId: 'sol-again', model: id, effort: 'high' };
  sse.stream.onEvent({ ...session, accountId: 'pro', serviceTier: 'ultrafast' });
  codexApi.pool = async () => ({ ...pool, activeId: 'plus' });
  sse.stream.onEvent({ type: 'account-switch', to: 'plus', from: 'pro', reason: 'rate-limit' });
  sse.stream.onEvent({ ...session, accountId: 'plus', serviceTier: 'fast' });
  assert.equal(threadOf('sol-again').last.serviceTier, 'fast', '同一轮换号后记录接手账号的实际速度');
});

test('备用号目录刷新后，迟到的上一次请求不应收回 Ultrafast', async () => {
  const old = Promise.withResolvers();
  codexApi.models = () => old.promise;
  const first = loadModels();
  const both = { ...models.merged[0], serviceTiers: [{ id: 'ultrafast' }, { id: 'priority' }] };
  codexApi.models = async () => ({ merged: [both] });
  await loadModels();
  old.resolve(models);
  await first;
  assert.deepEqual(findModel(model).speeds, ['fast', 'ultrafast']);
});

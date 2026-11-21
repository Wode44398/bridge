'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const shortcuts = require('./shortcuts.cjs');

const { normalize, conflictKey, resolve, patch, splitAccelerator, ACTIONS } = shortcuts;

test('normalize：修饰键顺序与别名归一，写法不同的同一个键归到同一个字符串', () => {
  assert.equal(normalize('ctrl+alt+k'), 'Control+Alt+K');
  assert.equal(normalize('Alt+Ctrl+K'), 'Control+Alt+K');
  assert.equal(normalize('CmdOrCtrl+Alt+Space'), 'CommandOrControl+Alt+Space');
  assert.equal(normalize('  shift + control + f11 '), 'Control+Shift+F11');
  assert.equal(normalize('win+alt+enter'), 'Alt+Super+Return');
});

test('normalize：裸键一律拒绝——注册它等于把那个键从整个系统抢走', () => {
  assert.equal(normalize('K'), '');
  assert.equal(normalize('Space'), '');
  assert.equal(normalize('F5'), '');
  // F13~F24 没有字符语义，单独用是合理的
  assert.equal(normalize('F13'), 'F13');
  assert.equal(normalize('f24'), 'F24');
});

test('normalize：拒绝残缺与畸形输入', () => {
  assert.equal(normalize(''), '');
  assert.equal(normalize(null), '');
  assert.equal(normalize(undefined), '');
  assert.equal(normalize('Ctrl'), '', '只有修饰键没有主键');
  assert.equal(normalize('Ctrl+A+B'), '', '两个主键');
  assert.equal(normalize('Ctrl+Ctrl+A'), '', '重复修饰键');
  assert.equal(normalize('Ctrl+Nope'), '', '认不出的键名');
  assert.equal(normalize('Ctrl+F25'), '', '越界的功能键');
  assert.equal(normalize('Ctrl+ +A'), '', '空 token');
});

test('splitAccelerator：末尾的 + 是主键本身而不是分隔符', () => {
  assert.deepEqual(splitAccelerator('Ctrl++'), ['Ctrl', '+']);
  assert.deepEqual(splitAccelerator('Ctrl+Alt+K'), ['Ctrl', 'Alt', 'K']);
  assert.equal(normalize('Ctrl++'), 'Control+Plus');
});

test('conflictKey：Windows 上 CommandOrControl 与 Control 是同一个物理键', () => {
  assert.equal(conflictKey('CmdOrCtrl+Alt+K', 'win32'), conflictKey('Ctrl+Alt+K', 'win32'));
  assert.equal(conflictKey('CmdOrCtrl+Alt+K', 'darwin'), conflictKey('Command+Alt+K', 'darwin'));
  assert.notEqual(conflictKey('Ctrl+Alt+K', 'darwin'), conflictKey('Command+Alt+K', 'darwin'));
  assert.equal(conflictKey('garbage', 'win32'), '');
});

test('resolve：空配置 = 全部默认值，且默认值之间不许自相冲突', () => {
  const { items, duplicates } = resolve({}, 'win32');
  assert.equal(items.length, ACTIONS.length);
  assert.deepEqual(duplicates, [], '出厂默认键位互相撞车属于低级错误');
  for (const item of items) {
    assert.ok(item.accelerator, `${item.id} 应有键位`);
    assert.equal(item.enabled, true);
    assert.equal(item.isDefault, true);
    assert.equal(item.invalid, '');
    assert.equal(item.duplicate, false);
  }
  // 急停键仍是原来那两个组合（既有用户的肌肉记忆不能被这次重构改掉）
  const byId = new Map(items.map((i) => [i.id, i.accelerator]));
  assert.equal(byId.get('stop-local-pc'), 'CommandOrControl+Alt+Shift+F11');
  assert.equal(byId.get('stop-remote-control'), 'CommandOrControl+Alt+Shift+F12');
});

test('resolve：用户改键生效，且 isDefault 随之翻转', () => {
  const { items } = resolve({ 'quick-ask': 'alt+shift+space' }, 'win32');
  const quick = items.find((i) => i.id === 'quick-ask');
  assert.equal(quick.accelerator, 'Alt+Shift+Space');
  assert.equal(quick.isDefault, false);
  assert.equal(quick.invalid, '');
});

test('resolve：显式空串 = 用户主动关掉这一条', () => {
  const { items } = resolve({ 'new-session': '' }, 'win32');
  const item = items.find((i) => i.id === 'new-session');
  assert.equal(item.enabled, false);
  assert.equal(item.accelerator, '');
});

test('resolve：配置被手改坏 → 退回默认值并留下原值，不让整条热键静默消失', () => {
  const { items } = resolve({ 'toggle-window': 'Ctrl+Nope' }, 'win32');
  const item = items.find((i) => i.id === 'toggle-window');
  assert.equal(item.accelerator, normalize('CommandOrControl+Alt+B'));
  assert.equal(item.enabled, true);
  assert.equal(item.invalid, 'Ctrl+Nope');
});

test('resolve：重复绑定被点名（后注册的那个本来会静默失踪）', () => {
  const { items, duplicates } = resolve({
    'quick-ask': 'Ctrl+Alt+B',        // 撞上 toggle-window 的默认值
  }, 'win32');
  assert.equal(duplicates.length, 1);
  assert.deepEqual(new Set(duplicates[0].ids), new Set(['quick-ask', 'toggle-window']));
  assert.equal(items.find((i) => i.id === 'quick-ask').duplicate, true);
  assert.equal(items.find((i) => i.id === 'toggle-window').duplicate, true);
  assert.equal(items.find((i) => i.id === 'new-session').duplicate, false);
});

test('resolve：关掉的那条不参与冲突判定', () => {
  const { duplicates } = resolve({ 'quick-ask': 'Ctrl+Alt+B', 'toggle-window': '' }, 'win32');
  assert.deepEqual(duplicates, []);
});

test('patch：改键落进配置，与默认等价时反而删掉（将来改默认值用户能跟上）', () => {
  const a = patch({}, 'quick-ask', 'alt+shift+space', 'win32');
  assert.equal(a.ok, true);
  assert.equal(a.saved['quick-ask'], 'Alt+Shift+Space');
  assert.equal(a.accelerator, 'Alt+Shift+Space');

  // 从动作表现取默认值，别写死——默认键位会因为实测被别的程序占用而调整。
  const fallback = ACTIONS.find((x) => x.id === 'quick-ask').default;
  const b = patch(a.saved, 'quick-ask', fallback.replace('CommandOrControl', 'Ctrl'), 'win32');
  assert.equal(b.ok, true);
  assert.equal('quick-ask' in b.saved, false, '与默认值等价 → 不留在配置里');
});

test('patch：空串关掉、null 恢复默认、非法值被挡在门外', () => {
  const off = patch({}, 'new-session', '', 'win32');
  assert.equal(off.ok, true);
  assert.equal(off.saved['new-session'], '');

  const back = patch(off.saved, 'new-session', null, 'win32');
  assert.equal(back.ok, true);
  assert.equal('new-session' in back.saved, false);

  const bad = patch({}, 'new-session', 'K', 'win32');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Ctrl/);

  const nope = patch({}, 'not-an-action', 'Ctrl+Alt+K', 'win32');
  assert.equal(nope.ok, false);
});

test('patch：不改动传入的配置对象（调用方还要用它兜底）', () => {
  const saved = { 'quick-ask': 'Alt+Shift+Space' };
  const frozen = { ...saved };
  patch(saved, 'quick-ask', 'Ctrl+Alt+J', 'win32');
  assert.deepEqual(saved, frozen);
});

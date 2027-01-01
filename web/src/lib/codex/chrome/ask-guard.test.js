import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveAsk, choiceKey } from './ask-guard.js';

const visible = { screen: 'chatgpt', settingsOpen: false };
const cx = { view: 'threads', drawer: false };
const panel = { active: true, qid: 'ask-a', currentId: 'ask-a', compact: false, dock: false, pop: '' };

test('后台、子页、弹层、旧卡和手机工作区不能接管作答', () => {
  assert.equal(liveAsk(visible, cx, panel), true);
  for (const patch of [{ screen: 'claude' }, { settingsOpen: true }])
    assert.equal(liveAsk({ ...visible, ...patch }, cx, panel), false);
  for (const view of ['timeline', 'inbox', 'search'])
    assert.equal(liveAsk(visible, { ...cx, view }, panel), false);
  for (const patch of [{ currentId: 'ask-b' }, { active: false }, { qid: '', currentId: '' }, { pop: 'picker' }, { dock: true, compact: true }])
    assert.equal(liveAsk(visible, cx, { ...panel, ...patch }), false);
  assert.equal(liveAsk(visible, { ...cx, drawer: true }, { ...panel, compact: true }), false);
  assert.equal(liveAsk(visible, cx, { ...panel, dock: true }), true);
});

test('快捷键只处理单次、无修饰的选项操作，保护新出现的审批', () => {
  const key = (k, extra = {}, age = 500) => choiceKey({ key: k, ...extra }, age);
  for (const flag of ['defaultPrevented', 'isComposing', 'repeat', 'metaKey', 'ctrlKey', 'shiftKey', 'altKey'])
    assert.equal(key('Enter', { [flag]: true }), '');
  for (const k of ['Enter', ' ', '1']) assert.equal(key(k, {}, 100), '');
  for (const k of ['Enter', ' ', '1', '9', 'ArrowUp', 'ArrowDown']) assert.equal(key(k), k);
  for (const k of ['0', 'Esc', 'F1', 'a', 'Tab']) assert.equal(key(k), '');
});

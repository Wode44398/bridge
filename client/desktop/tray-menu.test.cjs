'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { placeMenu, toNativeTemplate, PAD } = require('./tray-menu.cjs');

// 1920×1080、任务栏在下 48px
const WA = { x: 0, y: 0, width: 1920, height: 1032 };
const W = 348, H = 460;
const card = (b) => ({ left: b.x + PAD, top: b.y + PAD, right: b.x + b.width - PAD, bottom: b.y + b.height - PAD });

test('任务栏在下：卡片底边贴着工作区底边、横向以光标为中心', () => {
  const b = placeMenu({ cursor: { x: 1000, y: 1060 }, workArea: WA, width: W, height: H });
  assert.equal(card(b).bottom, 1032 - 6);
  assert.equal(b.x, 1000 - W / 2);
});

test('光标贴屏幕右缘：卡片整体夹回工作区', () => {
  const b = placeMenu({ cursor: { x: 1910, y: 1060 }, workArea: WA, width: W, height: H });
  assert.equal(card(b).right, 1920 - 6);
  assert.ok(card(b).bottom <= 1032);
});

test('任务栏在上 / 在右', () => {
  const top = placeMenu({ cursor: { x: 800, y: 10 }, workArea: { x: 0, y: 48, width: 1920, height: 1032 }, width: W, height: H });
  assert.equal(card(top).top, 48 + 6);
  const right = placeMenu({ cursor: { x: 1900, y: 600 }, workArea: { x: 0, y: 0, width: 1860, height: 1080 }, width: W, height: H });
  assert.equal(card(right).right, 1860 - 6);
});

test('第二块屏（负坐标）也按那块屏的工作区夹', () => {
  const wa = { x: -1280, y: 0, width: 1280, height: 984 };
  const b = placeMenu({ cursor: { x: -1275, y: 1000 }, workArea: wa, width: W, height: H });
  assert.equal(card(b).left, -1280 + 6);
  assert.equal(card(b).bottom, 984 - 6);
});

test('原生兜底：开关→checkbox、分段→同组 radio、动作回传 id 与值', () => {
  const calls = [];
  const model = {
    head: { title: 'bridge 主机', action: 'show', actionLabel: '显示 bridge 主机' },
    alerts: [{ id: 'stop-remote', label: '立即停止远程操作' }],
    sections: [
      { items: [{ id: 'console', label: '服务控制台' }] },
      { items: [
        { id: 'notify', kind: 'toggle', label: '提醒', checked: true },
        { id: 'local-pc', kind: 'segment', label: '本机 Agent', value: 'observe', options: [{ value: 'off', label: '关闭' }, { value: 'observe', label: '观察' }] },
      ] },
    ],
    quit: { id: 'quit', label: '退出' },
  };
  const items = toNativeTemplate(model, (id, value) => calls.push([id, value]));
  assert.deepEqual(items.map((i) => i.type || i.label), [
    '显示 bridge 主机', '立即停止远程操作', 'separator', '服务控制台', 'separator', 'checkbox', 'radio', 'radio', 'separator', '退出',
  ]);
  const toggle = items.find((i) => i.type === 'checkbox');
  toggle.click();
  const radios = items.filter((i) => i.type === 'radio');
  assert.equal(radios[1].checked, true);
  radios[0].click();
  assert.deepEqual(calls, [['notify', false], ['local-pc', 'off']]);
});

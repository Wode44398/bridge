'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const { createTrayMenu, placeMenu, toNativeTemplate, PAD } = require('./tray-menu.cjs');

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

test('托盘面板生命周期：收起后立即开启后台节流，闲置到期自动销毁进程，再次打开无缝重建', async () => {
  const wins = [];
  class FakeTrayWin extends EventEmitter {
    constructor(opts) {
      super();
      this.destroyed = false;
      this.visible = false;
      this.throttled = Boolean(opts.webPreferences?.backgroundThrottling);
      this.bounds = { x: 0, y: 0, width: opts.width, height: opts.height };
      this.webContents = new EventEmitter();
      this.webContents.send = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.setBackgroundThrottling = (v) => { this.throttled = Boolean(v); };
      wins.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    setAlwaysOnTop() {}
    setContentBounds(b) { this.bounds = { ...b }; }
    getContentBounds() { return { ...this.bounds }; }
    show() { this.visible = true; }
    focus() {}
    hide() { this.visible = false; }
    loadFile() {
      queueMicrotask(() => { if (!this.destroyed) this.webContents.emit('did-finish-load'); });
      return Promise.resolve();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit('closed');
    }
  }
  const ipcMain = new EventEmitter();
  const screen = {
    getCursorScreenPoint: () => ({ x: 900, y: 1050 }),
    getDisplayNearestPoint: () => ({ workArea: WA }),
  };
  const menu = createTrayMenu({
    BrowserWindow: FakeTrayWin,
    screen,
    ipcMain,
    buildModel: () => ({ head: { title: 'Bridge' }, sections: [] }),
    onAction: () => {},
    idleDestroyMs: 50,
  });
  try {
    assert.equal(menu.open(), true);
    assert.equal(menu.isAlive(), true);
    assert.equal(wins.length, 1);
    assert.equal(wins[0].throttled, false);

    menu.hide();
    assert.equal(wins[0].throttled, true, '隐藏后应开启后台节流');

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(menu.isAlive(), false, '闲置超时后应销毁隐藏的托盘窗口');
    assert.equal(wins[0].isDestroyed(), true);

    // 过防重开窗口（220ms）后再次打开：自动新建
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(menu.open(), true);
    assert.equal(menu.isAlive(), true);
    assert.equal(wins.length, 2);
  } finally {
    menu.dispose();
  }
});

'use strict';

// Pure permission policy shared by the Electron broker and its tests. Keep this
// separate from UI/prompt guidance: this is the authoritative hard boundary.
const OBSERVE_ACTIONS = new Set([
  'active_window', 'windows', 'processes', 'displays', 'cursor', 'screenshot', 'zoom', 'uia_tree', 'wait_for_window',
]);
// batch 里可以夹点击/输入，所以只在 control 档放行（执行层另有 30 步、等待合计 30 秒的上限，急停立即中止）
const CONTROL_ACTIONS = new Set([
  ...OBSERVE_ACTIONS,
  'launch', 'focus_window', 'set_window', 'close_window',
  'move', 'click', 'double_click', 'triple_click', 'right_click', 'scroll', 'type', 'key', 'uia_action', 'wait', 'batch',
]);

function normalizeMode(value) {
  return value === 'control' ? 'control' : value === 'observe' ? 'observe' : 'off';
}

function allowedActions(mode) {
  const normalized = normalizeMode(mode);
  if (normalized === 'control') return CONTROL_ACTIONS;
  if (normalized === 'observe') return OBSERVE_ACTIONS;
  return new Set();
}

function canRun(mode, action) {
  return allowedActions(mode).has(String(action || ''));
}

// 设备通道（device-agent.cjs）的 op 分级：
//   always  —— 自报与更新，不碰用户数据；
//   observe —— 看屏幕 / 读界面 / agent 自己的内置浏览器（独立分区，操作全程可见）/ 列出装了 Web Bridge 的浏览器；
//   control —— 动鼠标键盘、跑命令、读写文件、终端、转发本机端口、用户自己的浏览器（Web Bridge：带他全部登录态，读页面也算）。
// observe 档遇到 control 级的 op 不直接拒，而是弹窗问用户（本会话允许 / 一直允许 / 拒绝）——对标官方的逐次授权。
// 终端：开一个（pty.open）是 control 级；往【已经开着的】终端里打字 / 改尺寸 / 关掉 / 列出不再逐条问——
// 那个终端开的时候已经过了这一关，打字途中弹窗没法用。服务端只让用户自己的终端面板发 pty.*，agent 的工具发不了。
const ALWAYS_OPS = new Set(['sysinfo', 'state', 'client.update', 'pty.write', 'pty.resize', 'pty.kill', 'pty.list']);
// browser 参数指向用户自己的浏览器（不是空 / builtin 这类内置浏览器的叫法）；只列浏览器（action browsers）不算
const BUILTIN_BROWSER = /^\s*(builtin|built-in|internal|bridge|内置|内置浏览器)?\s*$/i;
function isUserBrowser(args = {}) {
  return String(args.action || '') !== 'browsers' && !BUILTIN_BROWSER.test(String(args.browser ?? ''));
}
function opClass(op, args = {}) {
  const name = String(op || '');
  if (ALWAYS_OPS.has(name)) return 'always';
  if (name === 'browsers') return 'observe';
  if (name === 'browser') return isUserBrowser(args) ? 'control' : 'observe';
  if (name === 'desktop') return OBSERVE_ACTIONS.has(String(args.action || '')) ? 'observe' : 'control';
  return 'control';
}

// 这一档下这个 op：'allow' 直接放行 | 'ask' 要问用户 | 'deny' 拒绝（关着的设备根本不在线，兜底）
function decide(mode, op, args = {}) {
  const tier = normalizeMode(mode);
  const cls = opClass(op, args);
  if (cls === 'always') return 'allow';
  if (tier === 'off') return 'deny';
  if (cls === 'observe') return 'allow';
  return tier === 'control' ? 'allow' : 'ask';
}

// Chromium 网页内容的无障碍树（UI Automation 读 bridge 自己界面要它）：按需开，用完关。
// 常开的代价（2026-10-21 实测）：会话流式输出时每次 DOM 变化都序列化整棵树发给主进程，主进程 CPU 0% → 120%+。
// 只有读界面 / 按控件操作 / 等窗口出现（以及可能夹着这些的 batch）才需要它。
const AX_ACTIONS = new Set(['uia_tree', 'uia_action', 'wait_for_window', 'batch']);
const AX_LINGER_MS = 120_000;   // 开了以后留多久：agent 读完界面通常紧接着按控件操作，别来回开关

/** 现在该不该由我们强开无障碍树：档位没关，且有桌面动作在跑，或上次需要它的动作还在留用期内。 */
function accessibilityWanted({ mode, inFlight = 0, now = Date.now(), until = 0 } = {}) {
  if (normalizeMode(mode) === 'off') return false;
  return inFlight > 0 || now < until;
}

module.exports = Object.freeze({
  OBSERVE_ACTIONS,
  CONTROL_ACTIONS,
  AX_ACTIONS,
  AX_LINGER_MS,
  normalizeMode,
  allowedActions,
  canRun,
  opClass,
  isUserBrowser,
  decide,
  accessibilityWanted,
});

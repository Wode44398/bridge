// 开机自启（开源路线 S1-3 / 审查 D11：选了本机服务端就默认开机自启）。
//
// 两条登记路，都以 --hidden 静默拉起到托盘（本机服务端随壳一起起来）：
//   ① 注册表 Run 键：设置页「开机自动启动」开关、本机服务端第一次设置好时的默认值都走它（app.setLoginItemSettings）；
//   ② 启动文件夹快捷方式：安装器「开机自动启动」任务放的 {userstartup}\<产品名>.lnk（installer/bridge-client.iss；
//      产品名随发行渠道变，见 build\stage.ps1 的 -ProductName），所以不按名字找，按「目标是不是本程序」认。
// 两条都算「已开」，关掉时两条都撤（快捷方式只撤指向本程序的，别的程序的不碰）。
// 关掉时还在客户端数据根写一个「App 里关过」的标记（config\autostart-off.json，打开时清掉）：
//   安装器升级（含自动更新的 /VERYSILENT）默认沿用上一次的任务，不看它就会把启动文件夹快捷方式又建回来；
//   iss 的 StartupShortcutWanted 认这个标记。本机服务端第一次设置好时的默认值也尊重它（defaultDecision 的 appOff）。
// 第二批 S1-15（不登录也运行）改由计划任务托管服务端，与这里的「登录后拉起壳」不冲突：壳起来后按端口沿用那个实例。
// Electron 的 app / shell 由调用方注入，判定「要不要替用户默认打开」的是纯函数 defaultDecision（可单测）。
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const AUTOSTART_ARGS = ['--hidden'];
// 「App 里关过开机自启」标记，相对客户端数据根；路径与 installer/bridge-client.iss 的 StartupTurnedOffInApp 一致
const OFF_MARKER = path.join('config', 'autostart-off.json');

/**
 * 本机服务端第一次设置好时，要不要替用户把开机自启打开。
 *   defaulted  以前已经替他决定过一次（client.json 的 localServer.autostartDefaulted）：之后他关掉的不再打开
 *   packaged   打包形态才支持（开发跑 electron.exe 时注册的是 electron 本体）
 *   installer  安装器记下的选择 { startup, explicit, server }（explicit = 全新安装时在任务页上看着默认值做的决定；
 *              server = 那次装了本机服务端。只在服务端语境下的明确取消才算拒绝——只装客户端时任务页本来就默认不勾）
 *   appOff     在 App 里（设置 › 通用、本机服务端完成页）亲手关过开机自启（OFF_MARKER 在）
 *   enabled    现在是不是已经开着
 * 回 'enable' | 'already' | 'declined' | 'off-in-app' | 'defaulted' | 'unsupported'。
 */
function defaultDecision({ defaulted = false, packaged = true, installer = null, appOff = false, enabled = false } = {}) {
  if (!packaged) return 'unsupported';
  if (defaulted) return 'defaulted';
  if (enabled) return 'already';
  if (installer && installer.explicit === true && installer.server === true && installer.startup !== true) return 'declined';
  if (appOff) return 'off-in-app';
  return 'enable';
}

/** 安装器写的 config\installer.json → { startup, explicit, server }；没有 / 读不出 → null。 */
function readInstallerChoice(clientHome) {
  try {
    const raw = fs.readFileSync(path.join(clientHome, 'config', 'installer.json'), 'utf8').replace(/^﻿/, '');
    const c = JSON.parse(raw);
    return c && typeof c === 'object'
      ? { startup: c.startup === true, explicit: c.explicit === true, server: c.server === true }
      : null;
  } catch { return null; }
}

/**
 * 启动文件夹（dir）里目标是本程序（execPath）的快捷方式，全路径列表。readLink = Electron 的 shell.readShortcutLink。
 * 读不了的、指向别处的一律不算。
 */
function startupShortcuts({ dir, execPath, readLink }) {
  const self = path.resolve(execPath).toLowerCase();
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.lnk')); } catch { return []; }
  const out = [];
  for (const name of names) {
    const lnk = path.join(dir, name);
    try {
      const target = String(readLink(lnk).target || '');
      if (target && path.resolve(target).toLowerCase() === self) out.push(lnk);
    } catch { /* 坏快捷方式：不算 */ }
  }
  return out;
}

/**
 * app / shell：Electron 的；appData：%APPDATA%；execPath：本程序 exe；clientHome：客户端数据根（放 OFF_MARKER，不给就不写）。
 * 回 { state(), set(enabled), turnedOffInApp() }。state() 与 IPC autostart:state 同一形状 { supported, enabled }。
 */
function createAutostart({ app, shell, appData, execPath, clientHome = '' }) {
  const dir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  const links = () => startupShortcuts({ dir, execPath, readLink: (p) => shell.readShortcutLink(p) });
  const marker = clientHome ? path.join(clientHome, OFF_MARKER) : '';
  // 标记尽力而为：写不进去只是下次升级可能把快捷方式建回来，不该让开关本身报失败
  function markOff(off) {
    if (!marker) return;
    try {
      if (off) {
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        fs.writeFileSync(marker, JSON.stringify({ off: true, at: new Date().toISOString() }) + '\n');
      } else {
        fs.rmSync(marker, { force: true });
      }
    } catch { /* 见上 */ }
  }
  const turnedOffInApp = () => Boolean(marker) && fs.existsSync(marker);
  function state() {
    if (!app.isPackaged) return { supported: false, enabled: false };
    try {
      // 合并 executableWillLaunchAtLogin：老版本 / 手工注册的不带 --hidden 变体也算「已开」
      const s = app.getLoginItemSettings({ args: AUTOSTART_ARGS });
      return { supported: true, enabled: Boolean(s.openAtLogin || s.executableWillLaunchAtLogin || links().length) };
    } catch { return { supported: false, enabled: false }; }
  }
  function set(enabled) {
    if (enabled) {
      app.setLoginItemSettings({ openAtLogin: true, args: AUTOSTART_ARGS });
      markOff(false);
      return;
    }
    // 两种 Run 键变体（当前 args / 无 args）一并清，再撤安装器放的快捷方式，最后记下「App 里关过」（升级别建回来）
    app.setLoginItemSettings({ openAtLogin: false, args: AUTOSTART_ARGS });
    app.setLoginItemSettings({ openAtLogin: false, args: [] });
    for (const lnk of links()) fs.rmSync(lnk, { force: true });
    markOff(true);
  }
  return { state, set, turnedOffInApp };
}

module.exports = { AUTOSTART_ARGS, OFF_MARKER, defaultDecision, readInstallerChoice, startupShortcuts, createAutostart };
